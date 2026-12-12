import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { ForbiddenException, forwardRef, HttpException, Inject, InternalServerErrorException, Logger } from '@nestjs/common';
import { NotFoundException } from '@nestjs/common';
import { ServiceUnavailableException } from '@nestjs/common';
import { RequestContext } from '../auth/request-context';
import { hashPassword } from '../auth/password';
import { requireRow } from '../common/not-found';
import { DatabaseService } from '../database/database.service';
import { CommunicationService } from '../communication/communication.service';
import { DocumentDeliveryTrigger } from '../communication/shared/enums/document-delivery-trigger.enum';
import { DocumentType } from '../communication/shared/enums/document-type.enum';
import { EmailService } from '../email/email.service';
import { AutomationsService } from '../automations/automations.service';
import {
  buildLeaseContractDocxBuffer,
  formatDateInTimeZone,
  buildLeaseContractHtml,
  getDocxBufferSha256,
  getLeaseContractTemplateMetadata,
  renderLeaseContractTemplate,
  unresolvedPlaceholders,
} from '../leases/lease-contracts';
import { DocumentRendererService } from '../documents/document-renderer.service';
import { DocumentTemplateService } from '../documents/document-template.service';
import { PdfRendererService } from '../documents/pdf-renderer.service';
import { LEASE_DOCUMENT_RENDERER_VERSION, LEASE_PDF_MIME_TYPE } from '../documents/document-storage.service';
import { isPlatformRole, normalizeRole } from './permissions';
import {
  CreatePlatformMembershipDto,
  CreatePlatformOrganizationDto,
  CreatePlatformUserDto,
  DisablePlatformOrganizationModuleDto,
  PlatformListQueryDto,
  PlatformOrganizationListQueryDto,
  ReactivatePlatformOrganizationDto,
  SuspendPlatformOrganizationDto,
  UpdatePlatformMembershipDto,
  UpdatePlatformOrganizationDto,
  UpdatePlatformUserDto,
} from './settings.dto';

@Injectable()
export class SaasService {
  private readonly logger = new Logger(SaasService.name);
  private readonly companyStorageBucket = 'company';
  private readonly leaseContractStorageBucket = 'contracts';
  private readonly purchaseAttachmentStorageBucket = 'contracts';
  private readonly guaranteePaymentColumns = ['payment_type', 'lease_guarantee_id', 'cash_movement_id', 'idempotency_key'];
  private readonly allowedCompanyFileKinds = new Set(['logo', 'signature', 'stamp']);
  private readonly allowedCompanyFileMimeTypes = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml']);
  private readonly allowedPurchaseAttachmentMimeTypes = new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ]);
  private readonly platformModuleCatalogItems = [
    { code: 'CORE', label: 'Noyau applicatif', category: 'PLATFORM', description: 'Paramètres généraux et session.', icon: 'layers', is_core: true, is_assignable: false, is_active: true, dependencies: [] },
    { code: 'BUILDINGS', label: 'Immeubles', category: 'PROPERTY', description: 'Gestion des immeubles.', icon: 'building-2', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'UNITS', label: 'Unités locatives', category: 'PROPERTY', description: 'Gestion des appartements et unités.', icon: 'home', is_core: false, is_assignable: true, is_active: true, dependencies: ['BUILDINGS'] },
    { code: 'TENANTS', label: 'Locataires', category: 'PROPERTY', description: 'Gestion des locataires.', icon: 'users', is_core: false, is_assignable: true, is_active: true, dependencies: ['UNITS'] },
    { code: 'LEASES', label: 'Baux', category: 'PROPERTY', description: 'Gestion des baux et contrats.', icon: 'scroll-text', is_core: false, is_assignable: true, is_active: true, dependencies: ['TENANTS'] },
    { code: 'FINANCE', label: 'Finance', category: 'FINANCE', description: 'Factures, paiements et synthèse financière.', icon: 'credit-card', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'CASH', label: 'Caisse principale', category: 'FINANCE', description: 'Mouvements de caisse principale.', icon: 'wallet-cards', is_core: false, is_assignable: true, is_active: true, dependencies: ['FINANCE'] },
    { code: 'BANKING', label: 'Banque', category: 'FINANCE', description: 'Comptes bancaires et transactions.', icon: 'landmark', is_core: false, is_assignable: true, is_active: true, dependencies: ['FINANCE'] },
    { code: 'GUARANTEE_CASH', label: 'Caisse garanties', category: 'FINANCE', description: 'Garanties locatives et encaissements associés.', icon: 'shield-check', is_core: false, is_assignable: true, is_active: true, dependencies: ['FINANCE'] },
    { code: 'STOCK', label: 'Stock', category: 'OPERATIONS', description: 'Articles, mouvements et inventaires.', icon: 'boxes', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'MAINTENANCE', label: 'Maintenance', category: 'OPERATIONS', description: 'Demandes, interventions et suivi technique.', icon: 'wrench', is_core: false, is_assignable: true, is_active: true, dependencies: ['BUILDINGS'] },
    { code: 'HR', label: 'Ressources humaines', category: 'OPERATIONS', description: 'Employés, contrats et paie.', icon: 'briefcase-business', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'DOCUMENTS', label: 'Documents', category: 'PLATFORM', description: 'Bibliothèque documentaire et pièces jointes.', icon: 'folder-open', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'COMMUNICATION', label: 'Communication', category: 'PLATFORM', description: 'Emails, SMS, journaux et notifications.', icon: 'message-square', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'REPORTS', label: 'Rapports', category: 'PLATFORM', description: 'Rapports et exports métier.', icon: 'file-text', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'WORKFLOW', label: 'Workflow', category: 'PLATFORM', description: 'Circuits d’approbation et tâches.', icon: 'workflow', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE'] },
    { code: 'SALES', label: 'Ventes immobilières', category: 'COMMERCIAL', description: 'Réservations, souscriptions et recouvrement commercial.', icon: 'line-chart', is_core: false, is_assignable: true, is_active: true, dependencies: ['CORE', 'FINANCE'] },
  ] as const;
  private readonly documentRenderer = new DocumentRendererService();
  private readonly documentTemplate = new DocumentTemplateService();
  private readonly pdfRenderer = new PdfRendererService();

  constructor(
    private readonly db: DatabaseService,
    private readonly context: RequestContext,
    private readonly emailService: EmailService,
    @Inject(forwardRef(() => CommunicationService))
    private readonly communicationService: CommunicationService,
    @Inject(forwardRef(() => AutomationsService))
    private readonly automationsService: AutomationsService,
  ) {}

  async findAll(table: string, orderBy = 'id DESC') {
    const { rows } = await this.db.query(`SELECT * FROM ${table} WHERE organization_id = $1 AND deleted_at IS NULL ORDER BY ${orderBy}`, [
      this.context.organizationId(),
    ]);
    return rows;
  }

  async insert(table: string, body: Record<string, unknown>, allowed: string[]) {
    const payload: Record<string, unknown> = { ...body, organization_id: this.context.organizationId() };
    const keys = [...allowed, 'organization_id'].filter((key, index, arr) => arr.indexOf(key) === index && payload[key] !== undefined);
    if (!keys.length) throw new BadRequestException('No data provided');
    const values = keys.map((key) => payload[key]);
    const placeholders = keys.map((_, index) => `$${index + 1}`);
    const { rows } = await this.db.query(
      `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
      values,
    );
    return rows[0];
  }

  async updateById(table: string, id: number, body: Record<string, unknown>, allowed: string[]) {
    const keys = allowed.filter((key) => body[key] !== undefined);
    if (!keys.length) throw new BadRequestException('No data provided');
    const assignments = keys.map((key, index) => `${key} = $${index + 2}`);
    const { rows } = await this.db.query(
      `UPDATE ${table} SET ${assignments.join(', ')} WHERE id = $1 AND organization_id = $${keys.length + 2} AND deleted_at IS NULL RETURNING *`,
      [id, ...keys.map((key) => body[key]), this.context.organizationId()],
    );
    return requireRow(rows[0], table);
  }

  private normalizeMonth(value: unknown, fallback = new Date().getMonth() + 1) {
    const month = Number(value ?? fallback);
    if (!Number.isFinite(month) || month < 1 || month > 12) {
      throw new BadRequestException('Mois invalide');
    }
    return month;
  }

  private normalizeCompensationAmount(value: unknown, label: string) {
    const amount = Number(value ?? 0);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestException(`${label} doit être un montant positif ou nul.`);
    }
    return Number(amount.toFixed(2));
  }

  private employeeCompensationTotal(source: Record<string, unknown>) {
    const baseSalary = this.normalizeCompensationAmount(source.monthly_salary, 'Salaire de base');
    const transportAllowance = this.normalizeCompensationAmount(source.transport_allowance, 'Transport');
    const otherExpenses = this.normalizeCompensationAmount(source.other_expenses, 'Autres dépenses');
    return Number((baseSalary + transportAllowance + otherExpenses).toFixed(2));
  }

  private normalizeYear(value: unknown, fallback = new Date().getFullYear()) {
    const year = Number(value ?? fallback);
    if (!Number.isFinite(year) || year < 2000) {
      throw new BadRequestException('Année invalide');
    }
    return year;
  }

  private calculateMonthlyAttendanceMetrics(monthlySalary: number, workingDays: number, unjustifiedAbsenceDays: number, advancesTotal: number) {
    const safeWorkingDays = Math.max(Number(workingDays || 0), 1);
    const dailySalary = Number(monthlySalary || 0) / safeWorkingDays;
    const absenceDeduction = dailySalary * Math.max(Number(unjustifiedAbsenceDays || 0), 0);
    const estimatedNetSalary = Math.max(Number(monthlySalary || 0) - absenceDeduction - Number(advancesTotal || 0), 0);
    return {
      dailySalary: Number(dailySalary.toFixed(2)),
      absenceDeduction: Number(absenceDeduction.toFixed(2)),
      estimatedNetSalary: Number(estimatedNetSalary.toFixed(2)),
    };
  }

  private async monthlyAdvanceTotal(client: PoolClient, employeeId: number, month: number, year: number) {
    const { rows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0)::NUMERIC(12,2) AS total
       FROM salary_advances
       WHERE employee_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
         AND status = 'PAID'
         AND EXTRACT(MONTH FROM advance_date) = $3
         AND EXTRACT(YEAR FROM advance_date) = $4`,
      [employeeId, this.context.organizationId(), month, year],
    );
    return Number(rows[0]?.total ?? 0);
  }

  private normalizeAttendancePayload(body: Record<string, unknown>) {
    const employeeId = Number(body.employee_id ?? 0);
    const month = this.normalizeMonth(body.month);
    const year = this.normalizeYear(body.year);
    const workingDays = Number(body.working_days ?? 0);
    const paidLeaveDays = Number(body.paid_leave_days ?? 0);
    const sickDays = Number(body.sick_days ?? 0);
    const unjustifiedAbsenceDays = Number(body.unjustified_absence_days ?? 0);
    const lateCount = Number(body.late_count ?? 0);
    const overtimeHours = Number(body.overtime_hours ?? 0);
    const presentDays = body.present_days !== undefined
      ? Number(body.present_days ?? 0)
      : Math.max(workingDays - paidLeaveDays - sickDays - unjustifiedAbsenceDays, 0);
    const totalDays = presentDays + paidLeaveDays + sickDays + unjustifiedAbsenceDays;

    if (!employeeId) throw new BadRequestException('Employé requis');
    if (workingDays <= 0) throw new BadRequestException('Le nombre de jours ouvrables doit être supérieur à 0.');
    if (totalDays > workingDays) {
      throw new BadRequestException('La somme présence + congés payés + maladie + absences non justifiées ne peut pas dépasser les jours ouvrables.');
    }

    return {
      employeeId,
      month,
      year,
      workingDays,
      presentDays,
      paidLeaveDays,
      sickDays,
      unjustifiedAbsenceDays,
      lateCount,
      overtimeHours,
      observations: body.observations ?? null,
      status: body.status ?? 'DRAFT',
    };
  }

  private isOptionalSchemaError(error: any) {
    return error?.code === '42P01' || error?.code === '42703';
  }

  private async queryOptionalRows<T extends Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
    fallbackSql?: string,
    fallbackParams: unknown[] = params,
  ) {
    try {
      const { rows } = await this.db.query<T>(sql, params);
      return rows;
    } catch (error) {
      if (fallbackSql && this.isOptionalSchemaError(error)) {
        const { rows } = await this.db.query<T>(fallbackSql, fallbackParams);
        return rows;
      }
      if (this.isOptionalSchemaError(error)) {
        return [] as T[];
      }
      throw error;
    }
  }

  private async tryPayrollDetailQuery(sql: string, params: unknown[]) {
    try {
      const { rows } = await this.db.query(sql, params);
      return rows;
    } catch (error) {
      if (this.isOptionalSchemaError(error)) {
        return [];
      }
      throw error;
    }
  }

  private async upsertEmployeeMonthlyAttendance(client: PoolClient, payload: ReturnType<SaasService['normalizeAttendancePayload']>) {
    const employee = await client.query(
      `SELECT id, monthly_salary, transport_allowance, other_expenses
       FROM employees
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [payload.employeeId, this.context.organizationId()],
    );
    const employeeRow = requireRow(employee.rows[0], 'Employee');
    const existing = await client.query(
      `SELECT id, status
       FROM employee_monthly_attendance
       WHERE organization_id = $1 AND employee_id = $2 AND month = $3 AND year = $4 AND deleted_at IS NULL`,
      [this.context.organizationId(), payload.employeeId, payload.month, payload.year],
    );
    if (existing.rows[0] && existing.rows[0].status === 'VALIDATED') {
      throw new BadRequestException('Ce pointage mensuel est déjà validé et ne peut plus être modifié.');
    }

    const advancesTotal = await this.monthlyAdvanceTotal(client, payload.employeeId, payload.month, payload.year);
    const metrics = this.calculateMonthlyAttendanceMetrics(
      this.employeeCompensationTotal(employeeRow),
      payload.workingDays,
      payload.unjustifiedAbsenceDays,
      advancesTotal,
    );
    const { rows } = await client.query(
      `INSERT INTO employee_monthly_attendance (
         employee_id, month, year, working_days, present_days, paid_leave_days, sick_days,
         unjustified_absence_days, late_count, overtime_hours, absence_deduction,
         estimated_net_salary, observations, status, created_by, organization_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (organization_id, employee_id, year, month) WHERE deleted_at IS NULL
       DO UPDATE SET working_days = EXCLUDED.working_days,
                     present_days = EXCLUDED.present_days,
                     paid_leave_days = EXCLUDED.paid_leave_days,
                     sick_days = EXCLUDED.sick_days,
                     unjustified_absence_days = EXCLUDED.unjustified_absence_days,
                     late_count = EXCLUDED.late_count,
                     overtime_hours = EXCLUDED.overtime_hours,
                     absence_deduction = EXCLUDED.absence_deduction,
                     estimated_net_salary = EXCLUDED.estimated_net_salary,
                     observations = EXCLUDED.observations,
                     status = CASE WHEN employee_monthly_attendance.status = 'VALIDATED' THEN employee_monthly_attendance.status ELSE EXCLUDED.status END,
                     updated_at = NOW()
       RETURNING *`,
      [
        payload.employeeId,
        payload.month,
        payload.year,
        payload.workingDays,
        payload.presentDays,
        payload.paidLeaveDays,
        payload.sickDays,
        payload.unjustifiedAbsenceDays,
        payload.lateCount,
        payload.overtimeHours,
        metrics.absenceDeduction,
        metrics.estimatedNetSalary,
        payload.observations,
        payload.status,
        this.context.userId() ?? 1,
        this.context.organizationId(),
      ],
    );
    return rows[0];
  }

  async listUsers() {
    const currentUser = this.context.user();
    if (currentUser?.platform_role && isPlatformRole(currentUser.platform_role)) {
      const { rows } = await this.db.query(
        `SELECT
           au.id,
           au.first_name,
           au.last_name,
           au.email,
           au.role,
           au.status,
           au.organization_id,
           o.name AS organization_name,
           au.created_at
         FROM app_users au
         LEFT JOIN organizations o ON o.id = au.organization_id
         WHERE au.deleted_at IS NULL
         ORDER BY au.created_at DESC, au.id DESC`,
      );
      return rows;
    }

    try {
      const { rows } = await this.db.query(
        `SELECT
           au.id,
           au.first_name,
           au.last_name,
           au.email,
           uo.role_code AS role,
           au.status,
           uo.organization_id,
           o.name AS organization_name,
           au.created_at
         FROM user_organizations uo
         JOIN app_users au ON au.id = uo.user_id
         JOIN organizations o ON o.id = uo.organization_id
         WHERE uo.organization_id = $1
           AND uo.is_active = TRUE
           AND au.deleted_at IS NULL
           AND COALESCE(au.platform_role, '') = ''
         ORDER BY au.created_at DESC, au.id DESC`,
        [this.context.organizationId()],
      );
      return rows;
    } catch (error) {
      if (!this.isOptionalSchemaError(error)) throw error;
      const { rows } = await this.db.query(
        `SELECT
           au.id,
           au.first_name,
           au.last_name,
           au.email,
           COALESCE(au.role, 'VIEWER_CLIENT') AS role,
           au.status,
           au.organization_id,
           o.name AS organization_name,
           au.created_at
         FROM app_users au
         LEFT JOIN organizations o ON o.id = au.organization_id
         WHERE au.organization_id = $1
           AND au.deleted_at IS NULL
           AND COALESCE(au.platform_role, '') = ''
         ORDER BY au.created_at DESC, au.id DESC`,
        [this.context.organizationId()],
      );
      return rows;
    }
  }

  async createScopedUser(body: Record<string, unknown>) {
    const roleCode = this.normalizeScopedUserRole(body.role);
    const password = String(body.password ?? body.password_hash ?? 'demo');
    const firstName = String(body.first_name ?? '').trim();
    const lastName = String(body.last_name ?? '').trim();
    const email = String(body.email ?? '').trim();
    const status = String(body.status ?? 'ACTIVE').trim().toUpperCase() || 'ACTIVE';
    const organizationId = this.context.organizationId();

    if (!firstName || !lastName || !email) {
      throw new BadRequestException('Nom, prénom et adresse e-mail sont obligatoires.');
    }

    const existing = await this.db.query(
      `SELECT id FROM app_users WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
      [email],
    );
    if (existing.rows[0]) {
      throw new ConflictException('Un utilisateur avec cette adresse e-mail existe déjà.');
    }

    const { rows } = await this.db.query(
      `INSERT INTO app_users (
         first_name, last_name, email, password_hash, role, status, organization_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        firstName,
        lastName,
        email,
        await hashPassword(password),
        roleCode,
        status,
        organizationId,
      ],
    );

    const created = rows[0];
    try {
      await this.db.query(
        `INSERT INTO user_organizations (
           user_id, organization_id, role_code, is_active, is_default
         )
         VALUES ($1, $2, $3, TRUE, TRUE)
         ON CONFLICT (user_id, organization_id)
         DO UPDATE SET role_code = EXCLUDED.role_code, is_active = TRUE, updated_at = NOW()`,
        [created.id, organizationId, roleCode],
      );
    } catch (error) {
      if (!this.isOptionalSchemaError(error)) throw error;
    }

    return {
      ...created,
      role: roleCode,
      organization_name: this.context.user()?.organization_name ?? `Organisation ${organizationId}`,
    };
  }

  async updateScopedUser(id: number, body: Record<string, unknown>) {
    const currentUser = this.context.user();
    const organizationId = this.context.organizationId();
    const isPlatformUser = Boolean(currentUser?.platform_role && isPlatformRole(currentUser.platform_role));
    const roleCode = body.role !== undefined ? this.normalizeScopedUserRole(body.role) : undefined;
    const targetUserResult = await this.db.query(
      `SELECT id, role FROM app_users WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [id],
    );
    const targetUser = requireRow(targetUserResult.rows[0], 'User');

    if (!isPlatformUser) {
      try {
        const membership = await this.db.query(
          `SELECT au.id
           FROM user_organizations uo
           JOIN app_users au ON au.id = uo.user_id
           WHERE au.id = $1
             AND uo.organization_id = $2
             AND uo.is_active = TRUE
             AND au.deleted_at IS NULL
             AND COALESCE(au.platform_role, '') = ''
           LIMIT 1`,
          [id, organizationId],
        );
        if (!membership.rows[0]) {
          throw new ConflictException('Utilisateur introuvable dans l’organisation active.');
        }
      } catch (error) {
        if (!this.isOptionalSchemaError(error)) throw error;
        const membership = await this.db.query(
          `SELECT id
           FROM app_users
           WHERE id = $1
             AND organization_id = $2
             AND deleted_at IS NULL
             AND COALESCE(platform_role, '') = ''
           LIMIT 1`,
          [id, organizationId],
        );
        if (!membership.rows[0]) {
          throw new ConflictException('Utilisateur introuvable dans l’organisation active.');
        }
      }
    }

    if (roleCode && isPlatformRole(targetUser.role)) {
      throw new ConflictException('Le rôle plateforme de cet utilisateur doit être géré séparément.');
    }

    const baseFields = ['first_name', 'last_name', 'email', 'status'] as const;
    const baseKeys = baseFields.filter((key) => body[key] !== undefined);
    if (baseKeys.length) {
      const assignments = baseKeys.map((key, index) => `${key} = $${index + 2}`);
      const values = baseKeys.map((key) => body[key]);
      const updated = await this.db.query(
        `UPDATE app_users
         SET ${assignments.join(', ')}
         WHERE id = $1 AND deleted_at IS NULL
         RETURNING *`,
        [id, ...values],
      );
      requireRow(updated.rows[0], 'User');
    }

    if (roleCode) {
      try {
        await this.db.query(
          `INSERT INTO user_organizations (user_id, organization_id, role_code, is_active, is_default)
           VALUES ($1, $2, $3, TRUE, FALSE)
           ON CONFLICT (user_id, organization_id)
           DO UPDATE SET role_code = EXCLUDED.role_code, is_active = TRUE, updated_at = NOW()`,
          [id, organizationId, roleCode],
        );
      } catch (error) {
        if (!this.isOptionalSchemaError(error)) throw error;
      }
      await this.db.query(
        `UPDATE app_users
         SET role = CASE WHEN organization_id = $2 THEN $3 ELSE role END
         WHERE id = $1 AND deleted_at IS NULL`,
        [id, organizationId, roleCode],
      );
    }

    try {
      const { rows } = await this.db.query(
        `SELECT
           au.*,
           COALESCE(uo.role_code, au.role) AS role,
           o.name AS organization_name
         FROM app_users au
         LEFT JOIN user_organizations uo
           ON uo.user_id = au.id
          AND uo.organization_id = $2
         LEFT JOIN organizations o ON o.id = COALESCE(uo.organization_id, au.organization_id)
         WHERE au.id = $1 AND au.deleted_at IS NULL
         LIMIT 1`,
        [id, organizationId],
      );
      return requireRow(rows[0], 'User');
    } catch (error) {
      if (!this.isOptionalSchemaError(error)) throw error;
      const { rows } = await this.db.query(
        `SELECT
           au.*,
           au.role AS role,
           o.name AS organization_name
         FROM app_users au
         LEFT JOIN organizations o ON o.id = au.organization_id
         WHERE au.id = $1 AND au.deleted_at IS NULL
         LIMIT 1`,
        [id],
      );
      return requireRow(rows[0], 'User');
    }
  }

  async platformOverview() {
    const statsQuery = async () => {
      try {
        return await this.db.query(
          `SELECT
             (SELECT COUNT(*)::INT FROM organizations) AS total_organizations,
             (SELECT COUNT(*)::INT FROM organizations WHERE status = 'ACTIVE') AS active_organizations,
             (SELECT COUNT(*)::INT FROM organizations WHERE status = 'SUSPENDED') AS suspended_organizations,
             (SELECT COUNT(*)::INT FROM app_users WHERE deleted_at IS NULL) AS total_users,
             (SELECT COUNT(*)::INT FROM app_users WHERE deleted_at IS NULL AND status = 'ACTIVE') AS active_users,
             (SELECT COUNT(*)::INT FROM (
                SELECT user_id
                FROM user_organizations
                WHERE is_active = TRUE
                GROUP BY user_id
                HAVING COUNT(*) > 1
              ) multi) AS multi_organization_users,
             (SELECT COUNT(*)::INT FROM user_organizations WHERE is_active = TRUE) AS active_memberships`,
        );
      } catch (error) {
        if (!this.isOptionalSchemaError(error)) throw error;
        return this.db.query(
          `SELECT
             (SELECT COUNT(*)::INT FROM organizations) AS total_organizations,
             (SELECT COUNT(*)::INT FROM organizations WHERE status = 'ACTIVE') AS active_organizations,
             (SELECT COUNT(*)::INT FROM organizations WHERE status = 'SUSPENDED') AS suspended_organizations,
             (SELECT COUNT(*)::INT FROM app_users WHERE deleted_at IS NULL) AS total_users,
             (SELECT COUNT(*)::INT FROM app_users WHERE deleted_at IS NULL AND status = 'ACTIVE') AS active_users,
             0::INT AS multi_organization_users,
             (SELECT COUNT(*)::INT FROM app_users WHERE deleted_at IS NULL AND organization_id IS NOT NULL) AS active_memberships`,
        );
      }
    };

    const [stats, latestOrganizations, latestActivity] = await Promise.all([
      statsQuery(),
      this.db.query(
        `SELECT id, name, slug, status, created_at
         FROM organizations
         ORDER BY created_at DESC, id DESC
         LIMIT 5`,
      ),
      this.platformActivity(),
    ]);

    return {
      stats: stats.rows[0],
      latestOrganizations: latestOrganizations.rows,
      latestActivity,
    };
  }

  async platformOrganizations(filters: PlatformOrganizationListQueryDto) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (filters.search) {
      params.push(`%${String(filters.search).trim()}%`);
      where.push(`(o.name ILIKE $${params.length} OR o.slug ILIKE $${params.length})`);
    }
    if (filters.status && filters.status !== 'ALL') {
      params.push(filters.status);
      where.push(`o.status = $${params.length}`);
    }
    if (filters.moduleCode && filters.moduleCode !== 'ALL') {
      params.push(filters.moduleCode);
      where.push(`EXISTS (
        SELECT 1
        FROM organization_modules om
        WHERE om.organization_id = o.id
          AND om.module_code = $${params.length}
          AND om.is_enabled = TRUE
      )`);
    }
    const sortByMap: Record<string, string> = {
      created_at: 'o.created_at',
      updated_at: 'COALESCE(o.reactivated_at, o.suspended_at, o.created_at)',
      name: 'o.name',
      slug: 'o.slug',
      status: 'o.status',
    };
    const sortColumn = sortByMap[String(filters.sortBy ?? 'created_at').toLowerCase()] ?? 'o.created_at';
    const sortDirection = String(filters.sortOrder ?? 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const { rows } = await this.db.query(
      `SELECT
         o.id,
         o.name,
         o.slug,
         o.status,
         o.created_at,
         COALESCE(o.reactivated_at, o.suspended_at, o.created_at) AS updated_at,
         o.suspended_at,
         o.suspension_reason,
         o.reactivated_at,
         o.reactivation_reason,
         cs.company_name,
         cs.email AS primary_email,
         cs.phone,
         cs.company_country AS country,
         cs.company_city AS city,
         (SELECT COUNT(*)::INT FROM app_users au WHERE au.organization_id = o.id AND au.deleted_at IS NULL) AS users_count,
         (SELECT COUNT(*)::INT FROM user_organizations uo WHERE uo.organization_id = o.id) AS memberships_count,
         COALESCE((
           SELECT json_agg(om.module_code ORDER BY om.module_code)
           FROM organization_modules om
           WHERE om.organization_id = o.id
             AND om.is_enabled = TRUE
         ), '[]'::json) AS active_modules
       FROM organizations o
       LEFT JOIN company_settings cs ON cs.organization_id = o.id AND cs.deleted_at IS NULL
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ${sortColumn} ${sortDirection}, o.id DESC`,
      params,
    );
    return rows;
  }

  async platformOrganizationDetail(id: number) {
    const { rows } = await this.db.query(
      `SELECT
         o.*,
         COALESCE(o.reactivated_at, o.suspended_at, o.created_at) AS updated_at,
         cs.company_name,
         cs.legal_name,
         cs.email AS primary_email,
         cs.phone,
         cs.company_country AS country,
         cs.company_city AS city,
         cs.currency,
         cs.language,
         cs.timezone,
         (
           SELECT COUNT(*)::INT
           FROM app_users au
           WHERE au.organization_id = o.id
             AND au.deleted_at IS NULL
         ) AS users_count,
         (
           SELECT COUNT(*)::INT
           FROM user_organizations uo
           WHERE uo.organization_id = o.id
         ) AS memberships_count,
         COALESCE((
           SELECT json_agg(om.module_code ORDER BY om.module_code)
           FROM organization_modules om
           WHERE om.organization_id = o.id
             AND om.is_enabled = TRUE
         ), '[]'::json) AS active_modules
       FROM organizations o
       LEFT JOIN company_settings cs ON cs.organization_id = o.id AND cs.deleted_at IS NULL
       WHERE o.id = $1
       LIMIT 1`,
      [id],
    );
    return requireRow(rows[0], 'Organization');
  }

  async platformOrganizationActivity(id: number) {
    await this.platformOrganizationDetail(id);
    const { rows } = await this.db.query(
      `SELECT
         id,
         action,
         target_user_id,
         organization_id,
         before_json,
         after_json,
         created_at
       FROM platform_admin_audit_logs
       WHERE organization_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
      [id],
    );
    return rows;
  }

  async platformModulesCatalog() {
    try {
      const { rows } = await this.db.query(
        `SELECT code, label, category, description, icon, is_core, is_assignable, is_active, dependencies, sort_order
         FROM modules_catalog
         WHERE is_active = TRUE
         ORDER BY sort_order ASC, code ASC`,
      );
      if (rows.length) return rows;
    } catch (error) {
      if (!this.isOptionalSchemaError(error)) throw error;
    }
    return this.platformModuleCatalogItems.map((module, index) => ({
      ...module,
      dependencies: JSON.stringify(module.dependencies),
      sort_order: index + 1,
    }));
  }

  async platformOrganizationModules(id: number) {
    await this.platformOrganizationDetail(id);
    const catalog = await this.platformModulesCatalog();
    const { rows } = await this.db.query(
      `SELECT
         module_code,
         is_enabled,
         enabled_at,
         enabled_by,
         disabled_at,
         disabled_by,
         disable_reason
       FROM organization_modules
       WHERE organization_id = $1`,
      [id],
    );
    const stateByCode = new Map(rows.map((row) => [String(row.module_code), row]));
    return catalog.map((item: Record<string, unknown>) => {
      const moduleCode = String(item.code);
      const state = stateByCode.get(moduleCode);
      return {
        ...item,
        organization_id: id,
        module_code: moduleCode,
        is_enabled: Boolean(state?.is_enabled),
        enabled_at: state?.enabled_at ?? null,
        enabled_by: state?.enabled_by ?? null,
        disabled_at: state?.disabled_at ?? null,
        disabled_by: state?.disabled_by ?? null,
        disable_reason: state?.disable_reason ?? null,
      };
    });
  }

  async platformSuspendOrganization(id: number, body: SuspendPlatformOrganizationDto) {
    this.ensureActorIsSuperAdmin();
    const existing = await this.platformOrganizationDetail(id);
    if (String(existing.status ?? '').toUpperCase() === 'ARCHIVED') {
      throw new ConflictException('PLATFORM_ORGANIZATION_ARCHIVED');
    }
    if (String(existing.status ?? '').toUpperCase() === 'SUSPENDED') {
      throw new ConflictException('PLATFORM_ORGANIZATION_ALREADY_SUSPENDED');
    }
    const reason = String(body.reason ?? '').trim();
    if (!reason) {
      throw new BadRequestException('PLATFORM_SUSPENSION_REASON_REQUIRED');
    }
    const { rows } = await this.db.query(
      `UPDATE organizations
       SET status = 'SUSPENDED',
           suspended_at = NOW(),
           suspended_by = $2,
           suspension_reason = $3,
           reactivated_at = NULL,
           reactivated_by = NULL,
           reactivation_reason = NULL
       WHERE id = $1
       RETURNING *`,
      [id, this.context.userId() ?? null, reason],
    );
    const updated = requireRow(rows[0], 'Organization');
    await this.writePlatformAudit('ORGANIZATION_SUSPENDED', null, id, existing, updated);
    return updated;
  }

  async platformReactivateOrganization(id: number, body: ReactivatePlatformOrganizationDto) {
    this.ensureActorIsSuperAdmin();
    const existing = await this.platformOrganizationDetail(id);
    if (String(existing.status ?? '').toUpperCase() === 'ARCHIVED') {
      throw new ConflictException('PLATFORM_ORGANIZATION_ARCHIVED');
    }
    const reason = String(body.reason ?? '').trim() || null;
    const { rows } = await this.db.query(
      `UPDATE organizations
       SET status = 'ACTIVE',
           reactivated_at = NOW(),
           reactivated_by = $2,
           reactivation_reason = $3
       WHERE id = $1
       RETURNING *`,
      [id, this.context.userId() ?? null, reason],
    );
    const updated = requireRow(rows[0], 'Organization');
    await this.writePlatformAudit('ORGANIZATION_REACTIVATED', null, id, existing, updated);
    return updated;
  }

  async platformEnableOrganizationModule(id: number, code: string) {
    this.ensureActorIsSuperAdmin();
    const organization = await this.platformOrganizationDetail(id);
    if (!this.isAccessibleOrganizationStatus(organization.status)) {
      throw new ConflictException('PLATFORM_ORGANIZATION_NOT_ACTIVE');
    }
    const moduleCode = this.normalizePlatformModuleCode(code);
    const moduleDefinition = await this.getPlatformModuleDefinition(moduleCode);
    if (!moduleDefinition.is_active) {
      throw new ConflictException('PLATFORM_MODULE_INACTIVE');
    }
    if (!moduleDefinition.is_assignable) {
      throw new ConflictException('PLATFORM_MODULE_NOT_ASSIGNABLE');
    }
    const dependencyCodes = this.normalizeModuleDependencies(moduleDefinition.dependencies);
    if (dependencyCodes.length) {
      const { rows } = await this.db.query<{ module_code: string }>(
        `SELECT module_code
         FROM organization_modules
         WHERE organization_id = $1
           AND is_enabled = TRUE
           AND module_code = ANY($2::text[])`,
        [id, dependencyCodes],
      );
      const enabledDependencyCodes = new Set(rows.map((row) => String(row.module_code)));
      const missingDependencies = dependencyCodes.filter((dependency) => !enabledDependencyCodes.has(dependency));
      if (missingDependencies.length) {
        throw new ConflictException(`PLATFORM_MODULE_DEPENDENCIES_MISSING:${missingDependencies.join(',')}`);
      }
    }
    const { rows } = await this.db.query(
      `INSERT INTO organization_modules (
         organization_id, module_code, is_enabled, enabled_at, enabled_by, disabled_at, disabled_by, disable_reason
       )
       VALUES ($1, $2, TRUE, NOW(), $3, NULL, NULL, NULL)
       ON CONFLICT (organization_id, module_code)
       DO UPDATE SET
         is_enabled = TRUE,
         enabled_at = NOW(),
         enabled_by = EXCLUDED.enabled_by,
         disabled_at = NULL,
         disabled_by = NULL,
         disable_reason = NULL
       RETURNING *`,
      [id, moduleCode, this.context.userId() ?? null],
    );
    const updated = requireRow(rows[0], 'Organization module');
    await this.writePlatformAudit('ORGANIZATION_MODULE_ENABLED', null, id, null, updated);
    return updated;
  }

  async platformDisableOrganizationModule(id: number, code: string, body: DisablePlatformOrganizationModuleDto) {
    this.ensureActorIsSuperAdmin();
    await this.platformOrganizationDetail(id);
    const moduleCode = this.normalizePlatformModuleCode(code);
    const moduleDefinition = await this.getPlatformModuleDefinition(moduleCode);
    if (moduleDefinition.is_core) {
      throw new ConflictException('PLATFORM_MODULE_CORE_REQUIRED');
    }
    const reason = String(body.reason ?? '').trim();
    if (!reason) {
      throw new BadRequestException('PLATFORM_MODULE_DISABLE_REASON_REQUIRED');
    }
    const { rows: dependentRows } = await this.db.query<{ module_code: string }>(
      `SELECT om.module_code
       FROM organization_modules om
       JOIN modules_catalog mc ON mc.code = om.module_code
       WHERE om.organization_id = $1
         AND om.is_enabled = TRUE
         AND om.module_code <> $2
         AND mc.dependencies @> to_jsonb(ARRAY[$2]::text[])`,
      [id, moduleCode],
    );
    if (dependentRows.length) {
      throw new ConflictException(`PLATFORM_MODULE_DEPENDENTS_ACTIVE:${dependentRows.map((row) => row.module_code).join(',')}`);
    }
    const before = await this.db.query(
      `SELECT *
       FROM organization_modules
       WHERE organization_id = $1
         AND module_code = $2
       LIMIT 1`,
      [id, moduleCode],
    );
    const { rows } = await this.db.query(
      `INSERT INTO organization_modules (
         organization_id, module_code, is_enabled, enabled_at, enabled_by, disabled_at, disabled_by, disable_reason
       )
       VALUES ($1, $2, FALSE, NULL, NULL, NOW(), $3, $4)
       ON CONFLICT (organization_id, module_code)
       DO UPDATE SET
         is_enabled = FALSE,
         disabled_at = NOW(),
         disabled_by = EXCLUDED.disabled_by,
         disable_reason = EXCLUDED.disable_reason
       RETURNING *`,
      [id, moduleCode, this.context.userId() ?? null, reason],
    );
    const updated = requireRow(rows[0], 'Organization module');
    await this.writePlatformAudit('ORGANIZATION_MODULE_DISABLED', null, id, before.rows[0] ?? null, updated);
    return updated;
  }

  async platformCreateOrganization(body: CreatePlatformOrganizationDto) {
    this.ensureActorIsSuperAdmin();
    const name = String(body.name ?? '').trim();
    const slug = String(body.slug ?? '').trim().toLowerCase();
    if (!name || !slug) throw new BadRequestException('PLATFORM_ORGANIZATION_REQUIRED');

    const { rows } = await this.db.query(
      `INSERT INTO organizations (name, slug, status)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [name, slug, String(body.status ?? 'ACTIVE').toUpperCase()],
    );
    const organization = rows[0];

    await this.db.query(
      `INSERT INTO company_settings (
         organization_id, company_name, legal_name, currency, language, timezone, created_by
       )
       VALUES ($1, $2, $2, 'USD', 'fr', 'Africa/Kinshasa', $3)
       ON CONFLICT (organization_id) DO NOTHING`,
      [organization.id, name, this.context.userId() ?? 1],
    );

    await this.writePlatformAudit('ORGANIZATION_CREATED', null, organization.id, null, organization);
    return organization;
  }

  async platformUpdateOrganization(id: number, body: UpdatePlatformOrganizationDto) {
    this.ensureActorIsSuperAdmin();
    const before = await this.db.query(`SELECT * FROM organizations WHERE id = $1 LIMIT 1`, [id]);
    const existing = requireRow(before.rows[0], 'Organization');
    const keys = (['name', 'slug', 'status'] as const).filter((key) => body[key] !== undefined);
    if (!keys.length) throw new BadRequestException('PLATFORM_UPDATE_EMPTY');
    const assignments = keys.map((key, index) => `${key} = $${index + 2}`);
    const { rows } = await this.db.query(
      `UPDATE organizations
       SET ${assignments.join(', ')}
       WHERE id = $1
       RETURNING *`,
      [id, ...keys.map((key) => key === 'slug' ? String(body[key]).toLowerCase() : body[key])],
    );
    const updated = requireRow(rows[0], 'Organization');
    await this.writePlatformAudit('ORGANIZATION_UPDATED', null, id, existing, updated);
    return updated;
  }

  async platformUsers(filters: PlatformListQueryDto) {
    const params: unknown[] = [];
    const where = ['au.deleted_at IS NULL'];
    if (filters.search) {
      params.push(`%${String(filters.search).trim()}%`);
      where.push(`(CONCAT(COALESCE(au.first_name, ''), ' ', COALESCE(au.last_name, '')) ILIKE $${params.length} OR au.email ILIKE $${params.length})`);
    }
    if (filters.status && filters.status !== 'ALL') {
      params.push(filters.status);
      where.push(`au.status = $${params.length}`);
    }

    try {
      const { rows } = await this.db.query(
        `SELECT
           au.id,
           au.first_name,
           au.last_name,
           au.email,
           au.status,
           au.role,
           au.platform_role,
           au.created_at,
           au.organization_id,
           default_org.organization_name,
           default_org.organization_slug,
           default_org.role_code AS default_membership_role,
           COALESCE(orgs.membership_count, 0)::INT AS organizations_count,
           COALESCE(orgs.organizations, '[]'::json) AS organizations
         FROM app_users au
         LEFT JOIN LATERAL (
           SELECT o.name AS organization_name, o.slug AS organization_slug, uo.role_code
           FROM user_organizations uo
           JOIN organizations o ON o.id = uo.organization_id
           WHERE uo.user_id = au.id AND uo.is_default = TRUE
           ORDER BY uo.id DESC
           LIMIT 1
         ) default_org ON TRUE
         LEFT JOIN LATERAL (
           SELECT
             COUNT(*) AS membership_count,
             json_agg(json_build_object(
               'organization_id', o.id,
               'organization_name', o.name,
               'organization_slug', o.slug,
               'role_code', uo.role_code,
               'is_active', uo.is_active,
               'is_default', uo.is_default
             ) ORDER BY o.name ASC) AS organizations
           FROM user_organizations uo
           JOIN organizations o ON o.id = uo.organization_id
           WHERE uo.user_id = au.id
         ) orgs ON TRUE
         WHERE ${where.join(' AND ')}
         ORDER BY au.created_at DESC, au.id DESC`,
        params,
      );
      return rows;
    } catch (error) {
      if (!this.isOptionalSchemaError(error)) throw error;
      const { rows } = await this.db.query(
        `SELECT
           au.id,
           au.first_name,
           au.last_name,
           au.email,
           au.status,
           au.role,
           au.platform_role,
           au.created_at,
           au.organization_id,
           o.name AS organization_name,
           o.slug AS organization_slug,
           COALESCE(au.role, 'VIEWER_CLIENT') AS default_membership_role,
           CASE WHEN au.organization_id IS NULL THEN 0 ELSE 1 END::INT AS organizations_count,
           CASE
             WHEN au.organization_id IS NULL THEN '[]'::json
             ELSE json_build_array(json_build_object(
               'organization_id', o.id,
               'organization_name', o.name,
               'organization_slug', o.slug,
               'role_code', COALESCE(au.role, 'VIEWER_CLIENT'),
               'is_active', TRUE,
               'is_default', TRUE
             ))
           END AS organizations
         FROM app_users au
         LEFT JOIN organizations o ON o.id = au.organization_id
         WHERE ${where.join(' AND ')}
         ORDER BY au.created_at DESC, au.id DESC`,
        params,
      );
      return rows;
    }
  }

  async platformCreateUser(body: CreatePlatformUserDto) {
    this.ensureActorIsSuperAdmin();
    const organizationId = Number(body.organization_id ?? 0);
    if (!organizationId) throw new BadRequestException('PLATFORM_ORGANIZATION_REQUIRED');
    await this.ensureActivePlatformOrganization(organizationId);
    const password = String(body.password ?? '');
    const firstName = String(body.first_name ?? '').trim();
    const lastName = String(body.last_name ?? '').trim();
    const email = String(body.email ?? '').trim();
    const status = String(body.status ?? 'ACTIVE').trim().toUpperCase() || 'ACTIVE';
    const platformRole = this.normalizePlatformRole(body.platform_role);
    if (!firstName || !lastName || !email) {
      throw new BadRequestException('Nom, prénom et adresse e-mail sont obligatoires.');
    }
    if (!password) {
      throw new BadRequestException('PLATFORM_PASSWORD_REQUIRED');
    }
    const { rows } = await this.db.query(
      `INSERT INTO app_users (
         first_name, last_name, email, password_hash, role, platform_role, status, organization_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [firstName, lastName, email, await hashPassword(password), 'VIEWER_CLIENT', platformRole, status, organizationId],
    );
    const created = rows[0];
    await this.writePlatformAudit('PLATFORM_USER_CREATED', created.id, created.organization_id ?? null, null, created);
    return this.sanitizePlatformUserResponse(created);
  }

  async platformUpdateUser(id: number, body: UpdatePlatformUserDto) {
    this.ensureActorIsSuperAdmin();
    const before = await this.db.query(`SELECT * FROM app_users WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
    const existing = requireRow(before.rows[0], 'User');
    const keys = (['first_name', 'last_name', 'email', 'status', 'platform_role'] as const).filter(
      (key) => body[key] !== undefined,
    );
    if (!keys.length) throw new BadRequestException('PLATFORM_UPDATE_EMPTY');
    const nextPlatformRole = body.platform_role === undefined ? String(existing.platform_role ?? '').trim().toUpperCase() || null : this.normalizePlatformRole(body.platform_role);
    const nextStatus = String(body.status ?? existing.status ?? 'ACTIVE').trim().toUpperCase() || 'ACTIVE';
    if (Number(existing.id) === Number(this.context.userId() ?? 0) && (nextStatus !== 'ACTIVE' || nextPlatformRole !== 'SUPER_ADMIN')) {
      throw new ConflictException('PLATFORM_USER_SELF_LOCKOUT');
    }
    if (String(existing.platform_role ?? '').trim().toUpperCase() === 'SUPER_ADMIN' && (nextStatus !== 'ACTIVE' || nextPlatformRole !== 'SUPER_ADMIN')) {
      const activeSuperAdmins = await this.countActiveSuperAdmins();
      if (activeSuperAdmins <= 1) {
        throw new ConflictException('LAST_ACTIVE_SUPER_ADMIN');
      }
    }
    const assignments = keys.map((key, index) => `${key} = $${index + 2}`);
    const { rows } = await this.db.query(
      `UPDATE app_users
       SET ${assignments.join(', ')}
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [
        id,
        ...keys.map((key) => {
          if (key === 'platform_role') return nextPlatformRole;
          if (key === 'status') return nextStatus;
          return body[key];
        }),
      ],
    );
    const updated = requireRow(rows[0], 'User');
    await this.writePlatformAudit('PLATFORM_USER_UPDATED', id, updated.organization_id ?? null, existing, updated);
    return this.sanitizePlatformUserResponse(updated);
  }

  async platformMemberships(filters: PlatformListQueryDto) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (filters.userId) {
      params.push(filters.userId);
      where.push(`uo.user_id = $${params.length}`);
    }
    if (filters.organizationId) {
      params.push(filters.organizationId);
      where.push(`uo.organization_id = $${params.length}`);
    }
    try {
      const { rows } = await this.db.query(
        `SELECT
           uo.id,
           uo.user_id,
           uo.organization_id,
           uo.role_code,
           uo.role_id,
           uo.is_active,
           uo.is_default,
           uo.created_at,
           uo.updated_at,
           CONCAT(COALESCE(au.first_name, ''), ' ', COALESCE(au.last_name, '')) AS user_name,
           au.email,
           o.name AS organization_name,
           o.slug AS organization_slug,
           r.name AS role_name
         FROM user_organizations uo
         JOIN app_users au ON au.id = uo.user_id
         JOIN organizations o ON o.id = uo.organization_id
         LEFT JOIN roles r ON r.id = uo.role_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY uo.created_at DESC, uo.id DESC`,
        params,
      );
      return rows;
    } catch (error) {
      if (!this.isOptionalSchemaError(error)) throw error;
      const fallbackWhere = where
        .map((clause) => clause.replace(/uo\.user_id/g, 'au.id').replace(/uo\.organization_id/g, 'au.organization_id'))
        .join(' AND ');
      const { rows } = await this.db.query(
        `SELECT
           au.id,
           au.id AS user_id,
           au.organization_id,
           COALESCE(au.role, 'VIEWER_CLIENT') AS role_code,
           NULL::INTEGER AS role_id,
           TRUE AS is_active,
           TRUE AS is_default,
           au.created_at,
           au.created_at AS updated_at,
           CONCAT(COALESCE(au.first_name, ''), ' ', COALESCE(au.last_name, '')) AS user_name,
           au.email,
           o.name AS organization_name,
           o.slug AS organization_slug,
           NULL::VARCHAR AS role_name
         FROM app_users au
         JOIN organizations o ON o.id = au.organization_id
         ${fallbackWhere ? `WHERE ${fallbackWhere}` : ''}
         ORDER BY au.created_at DESC, au.id DESC`,
        params,
      );
      return rows;
    }
  }

  async platformUpsertMembership(body: CreatePlatformMembershipDto) {
    this.ensureActorIsSuperAdmin();
    const userId = Number(body.user_id ?? 0);
    const organizationId = Number(body.organization_id ?? 0);
    const roleCode = this.normalizeScopedUserRole(body.role_code ?? 'VIEWER_CLIENT');
    const isActive = body.is_active === undefined ? true : Boolean(body.is_active);
    const isDefault = body.is_default === undefined ? false : Boolean(body.is_default);
    if (!userId || !organizationId) throw new BadRequestException('PLATFORM_MEMBERSHIP_REQUIRED');
    if (isDefault && !isActive) {
      throw new BadRequestException('PLATFORM_MEMBERSHIP_INACTIVE');
    }

    await this.ensureActivePlatformOrganization(organizationId);
    await this.ensureActivePlatformUser(userId);
    const roleId = await this.resolveOrganizationRoleId(organizationId, roleCode);

    return this.db.transaction(async (client) => {
      const before = await client.query(`SELECT * FROM user_organizations WHERE user_id = $1 AND organization_id = $2 LIMIT 1`, [userId, organizationId]);
      if (before.rows[0]) {
        throw new ConflictException('PLATFORM_MEMBERSHIP_ALREADY_EXISTS');
      }
      if (isDefault) {
        await client.query(`UPDATE user_organizations SET is_default = FALSE, updated_at = NOW() WHERE user_id = $1`, [userId]);
      }
      const { rows } = await client.query(
        `INSERT INTO user_organizations (
           user_id, organization_id, role_code, role_id, is_active, is_default, created_by, updated_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         RETURNING *`,
        [userId, organizationId, roleCode, roleId, isActive, isDefault, this.context.userId() ?? 1],
      );
      const membership = rows[0];
      await this.writePlatformAudit('MEMBERSHIP_CREATED', userId, organizationId, null, membership);
      return membership;
    });
  }

  async platformUpdateMembership(id: number, body: UpdatePlatformMembershipDto) {
    this.ensureActorIsSuperAdmin();
    const before = await this.db.query(`SELECT * FROM user_organizations WHERE id = $1 LIMIT 1`, [id]);
    const existing = requireRow(before.rows[0], 'Membership');
    await this.ensureActivePlatformOrganization(Number(existing.organization_id));
    await this.ensureActivePlatformUser(Number(existing.user_id));
    const nextRoleCode = body.role_code !== undefined
      ? this.normalizeScopedUserRole(body.role_code)
      : existing.role_code;
    const nextIsActive = body.is_active === undefined ? existing.is_active : Boolean(body.is_active);
    const nextIsDefault = body.is_default === undefined ? existing.is_default : Boolean(body.is_default);
    if (nextIsDefault && !nextIsActive) {
      throw new BadRequestException('PLATFORM_MEMBERSHIP_INACTIVE');
    }
    const roleId = await this.resolveOrganizationRoleId(existing.organization_id, nextRoleCode);
    return this.db.transaction(async (client) => {
      if (nextIsDefault) {
        await client.query(`UPDATE user_organizations SET is_default = FALSE, updated_at = NOW() WHERE user_id = $1`, [existing.user_id]);
      }
      const { rows } = await client.query(
        `UPDATE user_organizations
         SET role_code = $2,
             role_id = $3,
             is_active = $4,
             is_default = $5,
             updated_by = $6,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id, nextRoleCode, roleId, nextIsActive, nextIsDefault, this.context.userId() ?? 1],
      );
      const updated = requireRow(rows[0], 'Membership');
      await this.writePlatformAudit('MEMBERSHIP_UPDATED', updated.user_id, updated.organization_id, existing, updated);
      return updated;
    });
  }

  async platformRoles() {
    return {
      platformRoles: [
        { code: 'SUPER_ADMIN', label: 'Super administrateur', scope: 'PLATFORM' },
        { code: 'ADMIN_PLATFORM', label: 'Administrateur plateforme', scope: 'PLATFORM' },
      ],
      organizationRoles: [
        { code: 'ADMIN_CLIENT', label: 'Administrateur client', scope: 'ORGANIZATION' },
        { code: 'EDITOR_CLIENT', label: 'Utilisateur en écriture', scope: 'ORGANIZATION' },
        { code: 'VIEWER_CLIENT', label: 'Lecture seule', scope: 'ORGANIZATION' },
      ],
    };
  }

  async platformActivity() {
    try {
      const { rows } = await this.db.query(
        `SELECT
           pal.id,
           pal.actor_user_id,
           pal.target_user_id,
           pal.organization_id,
           pal.action,
           pal.created_at,
           CONCAT(COALESCE(actor.first_name, ''), ' ', COALESCE(actor.last_name, '')) AS actor_name,
           CONCAT(COALESCE(target.first_name, ''), ' ', COALESCE(target.last_name, '')) AS target_name,
           o.name AS organization_name
         FROM platform_admin_audit_logs pal
         LEFT JOIN app_users actor ON actor.id = pal.actor_user_id
         LEFT JOIN app_users target ON target.id = pal.target_user_id
         LEFT JOIN organizations o ON o.id = pal.organization_id
         ORDER BY pal.created_at DESC, pal.id DESC
         LIMIT 20`,
      );
      return rows;
    } catch (error: any) {
      if (error?.code === '42P01') return [];
      throw error;
    }
  }

  async createUser(body: Record<string, unknown>) {
    return this.createScopedUser(body);
  }

  private normalizePlatformModuleCode(value: string) {
    const normalized = String(value ?? '').trim().toUpperCase();
    if (!normalized) {
      throw new BadRequestException('PLATFORM_MODULE_REQUIRED');
    }
    return normalized;
  }

  private normalizeModuleDependencies(value: unknown) {
    if (Array.isArray(value)) {
      return value.map((item) => this.normalizePlatformModuleCode(String(item)));
    }
    if (typeof value === 'string' && value.trim()) {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.map((item) => this.normalizePlatformModuleCode(String(item))) : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  private async getPlatformModuleDefinition(moduleCode: string) {
    try {
      const { rows } = await this.db.query<{
        code: string;
        label: string;
        category: string;
        description: string | null;
        icon: string | null;
        is_core: boolean;
        is_assignable: boolean;
        is_active: boolean;
        dependencies: unknown;
      }>(
        `SELECT code, label, category, description, icon, is_core, is_assignable, is_active, dependencies
         FROM modules_catalog
         WHERE code = $1
         LIMIT 1`,
        [moduleCode],
      );
      if (rows[0]) {
        return rows[0];
      }
    } catch (error) {
      if (!this.isOptionalSchemaError(error)) throw error;
    }
    const fallback = this.platformModuleCatalogItems.find((item) => item.code === moduleCode);
    if (fallback) {
      return {
        ...fallback,
        dependencies: fallback.dependencies,
      };
    }
    throw new NotFoundException('PLATFORM_MODULE_NOT_FOUND');
  }

  private async ensurePlatformModuleExists(moduleCode: string) {
    await this.getPlatformModuleDefinition(moduleCode);
  }

  private ensureActorIsSuperAdmin() {
    const platformRole = String(this.context.user()?.platform_role ?? this.context.user()?.role ?? '').trim().toUpperCase();
    if (platformRole !== 'SUPER_ADMIN') {
      throw new ForbiddenException('PLATFORM_SUPER_ADMIN_REQUIRED');
    }
  }

  private normalizePlatformRole(role: unknown) {
    if (role === null) return null;
    const value = String(role ?? '').trim().toUpperCase();
    if (!value) return null;
    if (value === 'SUPER_ADMIN' || value === 'ADMIN_PLATFORM') return value;
    throw new BadRequestException('PLATFORM_ROLE_INVALID');
  }

  private normalizeScopedUserRole(role: unknown) {
    const value = String(role ?? 'EDITOR_CLIENT').trim().toUpperCase();
    if (value === 'ADMIN' || value === 'ADMIN_CLIENT') return 'ADMIN_CLIENT';
    if (['EDITOR', 'EDITOR_CLIENT', 'ACCOUNTANT', 'STAFF', 'AGENT', 'GESTIONNAIRE', 'COMPTABLE'].includes(value)) return 'EDITOR_CLIENT';
    if (value === 'VIEWER' || value === 'VIEWER_CLIENT' || !value) return 'VIEWER_CLIENT';
    throw new BadRequestException('PLATFORM_ROLE_INVALID');
  }

  private async ensureActivePlatformOrganization(organizationId: number) {
    const { rows } = await this.db.query(`SELECT id, status FROM organizations WHERE id = $1 LIMIT 1`, [organizationId]);
    const organization = requireRow(rows[0], 'Organization');
    if (!this.isAccessibleOrganizationStatus(organization.status)) {
      throw new ConflictException('ORGANIZATION_ACCESS_DENIED');
    }
    return organization;
  }

  private isAccessibleOrganizationStatus(status: unknown) {
    const normalized = String(status ?? '').trim().toUpperCase();
    return normalized === 'ACTIVE' || normalized === 'TEST';
  }

  private async ensureActivePlatformUser(userId: number) {
    const { rows } = await this.db.query(
      `SELECT id, status, platform_role
       FROM app_users
       WHERE id = $1 AND deleted_at IS NULL
       LIMIT 1`,
      [userId],
    );
    const user = requireRow(rows[0], 'User');
    if (String(user.status ?? '').trim().toUpperCase() !== 'ACTIVE') {
      throw new ConflictException('PLATFORM_USER_NOT_FOUND');
    }
    return user;
  }

  private async countActiveSuperAdmins() {
    const { rows } = await this.db.query(
      `SELECT COUNT(*)::INT AS count
       FROM app_users
       WHERE deleted_at IS NULL
         AND status = 'ACTIVE'
         AND COALESCE(platform_role, '') = 'SUPER_ADMIN'`,
    );
    return Number(rows[0]?.count ?? 0);
  }

  private async resolveOrganizationRoleId(organizationId: number, roleCode: string) {
    const candidates =
      roleCode === 'ADMIN_CLIENT'
        ? ['ADMIN']
        : roleCode === 'EDITOR_CLIENT'
          ? ['STAFF', 'ACCOUNTANT']
          : ['DIRECTOR'];
    const { rows } = await this.db.query(
      `SELECT id
       FROM roles
       WHERE organization_id = $1
         AND code = ANY($2::text[])
       ORDER BY CASE code
         WHEN 'ADMIN' THEN 1
         WHEN 'STAFF' THEN 2
         WHEN 'ACCOUNTANT' THEN 3
         WHEN 'DIRECTOR' THEN 4
         ELSE 99
       END
      LIMIT 1`,
      [organizationId, candidates],
    );
    if (!rows[0]?.id) {
      throw new ConflictException('PLATFORM_ROLE_ORGANIZATION_MISMATCH');
    }
    return rows[0].id;
  }

  private async writePlatformAudit(action: string, targetUserId: number | null, organizationId: number | null, beforeJson: unknown, afterJson: unknown) {
    try {
      await this.db.query(
        `INSERT INTO platform_admin_audit_logs (
           actor_user_id, target_user_id, organization_id, action, before_json, after_json
         )
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          this.context.userId(),
          targetUserId,
          organizationId,
          action,
          beforeJson ? JSON.stringify(this.sanitizePlatformAuditPayload(beforeJson)) : null,
          afterJson ? JSON.stringify(this.sanitizePlatformAuditPayload(afterJson)) : null,
        ],
      );
    } catch (error: any) {
      if (error?.code === '42P01') return;
      throw error;
    }
  }

  private sanitizePlatformAuditPayload(payload: unknown): unknown {
    if (Array.isArray(payload)) {
      return payload.map((item) => this.sanitizePlatformAuditPayload(item));
    }
    if (!payload || typeof payload !== 'object') {
      return payload;
    }
    const clone: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (['password', 'password_hash', 'jwt', 'token', 'refresh_token'].includes(key)) {
        clone[key] = '[REDACTED]';
        continue;
      }
      clone[key] = this.sanitizePlatformAuditPayload(value);
    }
    return clone;
  }

  private sanitizePlatformUserResponse(payload: Record<string, unknown>) {
    const { password_hash, password, ...safe } = payload;
    return safe;
  }

  workflowDefinitions() {
    return this.findAll('workflow_definitions', 'type, name');
  }

  async workflowInstances() {
    const { rows } = await this.db.query(
      `SELECT wi.*, CONCAT(u.first_name, ' ', u.last_name) AS requester_name
       FROM workflow_instances wi
       LEFT JOIN app_users u ON u.id = wi.requester_id
       WHERE wi.organization_id = $1 AND wi.deleted_at IS NULL
       ORDER BY wi.created_at DESC, wi.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async myWorkflowApprovals() {
    const role = this.context.user()?.role;
    const userId = this.context.userId();
    const { rows } = await this.db.query(
      `SELECT wi.*, ws.id AS step_id, ws.name AS step_name, ws.approver_role, ws.approver_user_id
       FROM workflow_instances wi
       JOIN workflow_steps ws ON ws.workflow_instance_id = wi.id
       WHERE wi.organization_id = $1
         AND wi.deleted_at IS NULL
         AND wi.status = 'PENDING'
         AND ws.status = 'PENDING'
         AND (ws.approver_role = $2 OR ws.approver_user_id = $3)
       ORDER BY wi.created_at`,
      [this.context.organizationId(), role, userId ?? null],
    );
    return rows;
  }

  async workflowDetail(id: number) {
    const workflow = await this.db.query(
      `SELECT wi.*, CONCAT(u.first_name, ' ', u.last_name) AS requester_name
       FROM workflow_instances wi
       LEFT JOIN app_users u ON u.id = wi.requester_id
       WHERE wi.id = $1 AND wi.organization_id = $2 AND wi.deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const row = requireRow(workflow.rows[0], 'Workflow');
    const steps = await this.db.query(
      `SELECT * FROM workflow_steps WHERE workflow_instance_id = $1 AND organization_id = $2 AND deleted_at IS NULL ORDER BY step_order`,
      [id, this.context.organizationId()],
    );
    const actions = await this.db.query(
      `SELECT wa.*, CONCAT(u.first_name, ' ', u.last_name) AS actor_name
       FROM workflow_actions wa
       LEFT JOIN app_users u ON u.id = wa.acted_by
       WHERE wa.workflow_instance_id = $1 AND wa.organization_id = $2 AND wa.deleted_at IS NULL
       ORDER BY wa.acted_at, wa.id`,
      [id, this.context.organizationId()],
    );
    return { ...row, steps: steps.rows, actions: actions.rows };
  }

  async createWorkflowInstance(body: Record<string, unknown>) {
    return this.db.transaction((client) => this.createWorkflowInstanceInTransaction(client, body));
  }

  async approveWorkflow(id: number, comment?: string) {
    return this.db.transaction(async (client) => {
      await this.ensureWorkflowStepCanAct(client, id);
      await client.query(
        `UPDATE workflow_steps
         SET status = 'APPROVED', comment = $3, acted_by = $4, acted_at = NOW()
         WHERE workflow_instance_id = $1 AND organization_id = $2 AND status = 'PENDING'`,
        [id, this.context.organizationId(), comment ?? null, this.context.userId() ?? 1],
      );
      const { rows } = await client.query(
        `UPDATE workflow_instances
         SET status = 'APPROVED', comment = $3, approved_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [id, this.context.organizationId(), comment ?? null],
      );
      await this.addWorkflowAction(client, id, 'APPROVED', comment);
      return rows[0];
    });
  }

  async rejectWorkflow(id: number, comment?: string) {
    return this.db.transaction(async (client) => {
      await this.ensureWorkflowStepCanAct(client, id);
      await client.query(
        `UPDATE workflow_steps
         SET status = 'REJECTED', comment = $3, acted_by = $4, acted_at = NOW()
         WHERE workflow_instance_id = $1 AND organization_id = $2 AND status = 'PENDING'`,
        [id, this.context.organizationId(), comment ?? null, this.context.userId() ?? 1],
      );
      const { rows } = await client.query(
        `UPDATE workflow_instances
         SET status = 'REJECTED', comment = $3, rejected_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [id, this.context.organizationId(), comment ?? null],
      );
      await this.addWorkflowAction(client, id, 'REJECTED', comment);
      return rows[0];
    });
  }

  async cancelWorkflow(id: number, comment?: string) {
    const { rows } = await this.db.query(
      `UPDATE workflow_instances SET status = 'CANCELLED', comment = $3, cancelled_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
      [id, this.context.organizationId(), comment ?? null],
    );
    return requireRow(rows[0], 'Workflow');
  }

  async employees() {
    const today = new Date().toISOString().slice(0, 10);
    const rows = await this.queryOptionalRows(
      `SELECT e.*,
              COALESCE(s.name, e.department) AS department,
              COALESCE(p.name, e.job_title) AS job_title,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS full_name,
              c.contract_number AS current_contract_number,
              c.contract_type AS current_contract_type,
              c.end_date AS current_contract_end_date,
              a.status AS attendance_status_today
       FROM employees e
       LEFT JOIN hr_services s
         ON s.id = e.service_id
        AND s.organization_id = e.organization_id
        AND s.deleted_at IS NULL
       LEFT JOIN hr_positions p
         ON p.id = e.position_id
        AND p.organization_id = e.organization_id
        AND p.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT ec.contract_number, ec.contract_type, ec.end_date
         FROM employee_contracts ec
         WHERE ec.employee_id = e.id
           AND ec.organization_id = e.organization_id
           AND ec.deleted_at IS NULL
         ORDER BY CASE WHEN ec.status = 'ACTIVE' THEN 0 ELSE 1 END, ec.start_date DESC, ec.id DESC
         LIMIT 1
       ) c ON TRUE
       LEFT JOIN employee_attendance a
         ON a.employee_id = e.id
        AND a.organization_id = e.organization_id
        AND a.deleted_at IS NULL
        AND a.attendance_date = $2::DATE
       WHERE e.organization_id = $1 AND e.deleted_at IS NULL
       ORDER BY e.created_at DESC, e.id DESC`,
      [this.context.organizationId(), today],
      `SELECT e.*,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS full_name,
              c.contract_number AS current_contract_number,
              c.contract_type AS current_contract_type,
              c.end_date AS current_contract_end_date,
              a.status AS attendance_status_today
       FROM employees e
       LEFT JOIN LATERAL (
         SELECT ec.contract_number, ec.contract_type, ec.end_date
         FROM employee_contracts ec
         WHERE ec.employee_id = e.id
           AND ec.organization_id = e.organization_id
           AND ec.deleted_at IS NULL
         ORDER BY CASE WHEN ec.status = 'ACTIVE' THEN 0 ELSE 1 END, ec.start_date DESC, ec.id DESC
         LIMIT 1
       ) c ON TRUE
       LEFT JOIN employee_attendance a
         ON a.employee_id = e.id
        AND a.organization_id = e.organization_id
        AND a.deleted_at IS NULL
        AND a.attendance_date = $2::DATE
       WHERE e.organization_id = $1 AND e.deleted_at IS NULL
       ORDER BY e.created_at DESC, e.id DESC`,
      [this.context.organizationId(), today],
    );
    return rows;
  }

  async createEmployee(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const serviceId = this.normalizeOptionalPositiveInt(body.service_id ?? body.serviceId);
      const positionId = this.normalizeOptionalPositiveInt(body.position_id ?? body.positionId);
      const serviceName = await this.resolveHrCatalogName(client, 'hr_services', serviceId, body.department);
      const positionName = await this.resolveHrCatalogName(client, 'hr_positions', positionId, body.job_title);
      const providedEmployeeNumber = String(body.employee_number ?? '').trim();
      const employeeNumber = providedEmployeeNumber && !providedEmployeeNumber.toLowerCase().includes('automatique')
        ? providedEmployeeNumber
        : await this.nextEmployeeNumber(client);
      const contractPayload = this.normalizeInitialEmployeeContractPayload(body, {
        contractType: body.contract_type,
        startDate: body.contract_start_date ?? body.start_date ?? body.hire_date,
        endDate: body.contract_end_date ?? body.end_date,
        salaryAmount: body.contract_salary_amount ?? body.salary_amount ?? this.employeeCompensationTotal(body),
        currency: body.contract_currency ?? body.currency,
        jobTitle: positionName,
        department: serviceName,
        observations: body.contract_observations ?? body.observations,
        status: body.contract_status,
      });
      const payload = {
        ...body,
        service_id: serviceId,
        position_id: positionId,
        department: serviceName,
        job_title: positionName,
        employee_number: employeeNumber,
        monthly_salary: this.normalizeCompensationAmount(body.monthly_salary, 'Salaire de base'),
        transport_allowance: this.normalizeCompensationAmount(body.transport_allowance, 'Transport'),
        other_expenses: this.normalizeCompensationAmount(body.other_expenses, 'Autres dépenses'),
        status: body.status ?? 'ACTIVE',
      };
      const employee = await this.insertInTransaction(client, 'employees', payload, [
        'employee_number', 'first_name', 'last_name', 'post_name', 'gender', 'birth_date', 'nationality', 'marital_status',
        'phone', 'secondary_phone', 'email', 'address', 'service_id', 'position_id', 'job_title', 'department', 'hire_date', 'contract_type',
        'assigned_site', 'manager_name', 'status', 'monthly_salary', 'transport_allowance', 'other_expenses', 'payment_method', 'bank_name', 'account_number',
        'mobile_money_number', 'id_document_type', 'id_document_number', 'identity_attachment_name', 'cv_attachment_name',
        'signed_contract_attachment_name', 'emergency_contact_name', 'emergency_contact_phone', 'internal_notes',
      ]);
      const contractNumber = await this.nextEmployeeContractNumber(client);
      const contract = await this.insertInTransaction(client, 'employee_contracts', {
        employee_id: employee.id,
        contract_number: contractNumber,
        ...contractPayload,
        created_by: this.context.userId() ?? 1,
      }, [
        'employee_id', 'contract_number', 'contract_type', 'start_date', 'end_date', 'salary_amount', 'currency',
        'job_title', 'department', 'contract_file_name', 'contract_file_url', 'observations', 'status', 'created_by',
      ]);
      return { ...employee, contract, contract_id: contract.id, contract_status: contract.status };
    });
  }

  async updateEmployee(id: number, body: Record<string, unknown>) {
    const serviceId = body.service_id !== undefined || body.serviceId !== undefined
      ? this.normalizeOptionalPositiveInt(body.service_id ?? body.serviceId)
      : undefined;
    const positionId = body.position_id !== undefined || body.positionId !== undefined
      ? this.normalizeOptionalPositiveInt(body.position_id ?? body.positionId)
      : undefined;
    const current = await this.db.query(
      `SELECT id, department, job_title, service_id, position_id
       FROM employees
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const employee = requireRow(current.rows[0], 'Employee');
    const serviceName = body.department !== undefined || serviceId !== undefined
      ? await this.resolveHrCatalogName(this.db, 'hr_services', serviceId ?? employee.service_id ?? null, body.department)
      : undefined;
    const positionName = body.job_title !== undefined || positionId !== undefined
      ? await this.resolveHrCatalogName(this.db, 'hr_positions', positionId ?? employee.position_id ?? null, body.job_title)
      : undefined;
    const payload = {
      ...body,
      service_id: serviceId,
      position_id: positionId,
      department: serviceName,
      job_title: positionName,
      monthly_salary: body.monthly_salary !== undefined ? this.normalizeCompensationAmount(body.monthly_salary, 'Salaire de base') : undefined,
      transport_allowance: body.transport_allowance !== undefined ? this.normalizeCompensationAmount(body.transport_allowance, 'Transport') : undefined,
      other_expenses: body.other_expenses !== undefined ? this.normalizeCompensationAmount(body.other_expenses, 'Autres dépenses') : undefined,
    };
    return this.updateById('employees', id, payload, [
      'employee_number', 'first_name', 'last_name', 'post_name', 'gender', 'birth_date', 'nationality', 'marital_status',
      'phone', 'secondary_phone', 'email', 'address', 'service_id', 'position_id', 'job_title', 'department', 'hire_date', 'contract_type',
      'assigned_site', 'manager_name', 'status', 'monthly_salary', 'transport_allowance', 'other_expenses', 'payment_method', 'bank_name', 'account_number',
      'mobile_money_number', 'id_document_type', 'id_document_number', 'identity_attachment_name', 'cv_attachment_name',
      'signed_contract_attachment_name', 'emergency_contact_name', 'emergency_contact_phone', 'internal_notes',
    ]);
  }

  async employeeDetail(id: number) {
    const organizationId = this.context.organizationId();
    const employee = await this.queryOptionalRows(
      `SELECT e.*,
              COALESCE(s.name, e.department) AS department,
              COALESCE(p.name, e.job_title) AS job_title,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS full_name
       FROM employees e
       LEFT JOIN hr_services s
         ON s.id = e.service_id
        AND s.organization_id = e.organization_id
        AND s.deleted_at IS NULL
       LEFT JOIN hr_positions p
         ON p.id = e.position_id
        AND p.organization_id = e.organization_id
        AND p.deleted_at IS NULL
       WHERE e.id = $1 AND e.organization_id = $2 AND e.deleted_at IS NULL`,
      [id, organizationId],
      `SELECT e.*, CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS full_name
       FROM employees e
       WHERE e.id = $1`,
      [id],
    );
    const advances = await this.queryOptionalRows(
      'SELECT * FROM salary_advances WHERE employee_id = $1 AND organization_id = $2 AND deleted_at IS NULL ORDER BY advance_date DESC, id DESC',
      [id, organizationId],
      'SELECT * FROM salary_advances WHERE employee_id = $1 ORDER BY advance_date DESC, id DESC',
      [id],
    );
    const leaves = await this.queryOptionalRows(
      'SELECT * FROM leaves WHERE employee_id = $1 AND organization_id = $2 AND deleted_at IS NULL ORDER BY start_date DESC, id DESC',
      [id, organizationId],
      'SELECT * FROM leaves WHERE employee_id = $1 ORDER BY start_date DESC, id DESC',
      [id],
    );
    const payrolls = await this.queryOptionalRows(
      'SELECT * FROM payrolls WHERE employee_id = $1 AND organization_id = $2 AND deleted_at IS NULL ORDER BY year DESC, month DESC',
      [id, organizationId],
      'SELECT * FROM payrolls WHERE employee_id = $1 ORDER BY year DESC, month DESC',
      [id],
    );
    const contracts = await this.queryOptionalRows(
      'SELECT * FROM employee_contracts WHERE employee_id = $1 AND organization_id = $2 AND deleted_at IS NULL ORDER BY start_date DESC, id DESC',
      [id, organizationId],
      'SELECT * FROM employee_contracts WHERE employee_id = $1 ORDER BY start_date DESC, id DESC',
      [id],
    );
    const attendance = await this.queryOptionalRows(
      `SELECT *
       FROM employee_monthly_attendance
       WHERE employee_id = $1 AND organization_id = $2 AND deleted_at IS NULL
       ORDER BY year DESC, month DESC, id DESC LIMIT 24`,
      [id, organizationId],
      `SELECT *
       FROM employee_monthly_attendance
       WHERE employee_id = $1
       ORDER BY year DESC, month DESC, id DESC LIMIT 24`,
      [id],
    );
    const audit = await this.queryOptionalRows(
      `SELECT action, resource, resource_id, status_code, metadata, created_at
       FROM audit_logs
       WHERE organization_id = $1
         AND deleted_at IS NULL
         AND (
           (resource = 'employees' AND resource_id = $2::TEXT)
           OR metadata::TEXT LIKE $3
         )
       ORDER BY created_at DESC
       LIMIT 40`,
      [organizationId, id, `%"employee_id":${id}%`],
    );
    const row = requireRow(employee[0], 'Employee');
    const documents = [
      row.identity_attachment_name ? { type: 'Pièce identité', file_name: row.identity_attachment_name } : null,
      row.cv_attachment_name ? { type: 'CV', file_name: row.cv_attachment_name } : null,
      row.signed_contract_attachment_name ? { type: 'Contrat signé', file_name: row.signed_contract_attachment_name } : null,
      ...contracts.filter((contract) => contract.contract_file_name).map((contract) => ({ type: 'Contrat RH', file_name: contract.contract_file_name })),
    ].filter(Boolean);
    const timeline = [
      { date: row.created_at, event: 'Création employé', description: row.full_name },
      ...contracts.map((contract) => ({ date: contract.start_date, event: 'Contrat', description: `${contract.contract_number} - ${contract.contract_type}` })),
      ...advances.map((advance) => ({ date: advance.advance_date, event: 'Avance', description: `Montant ${advance.amount}` })),
      ...leaves.map((leave) => ({ date: leave.start_date, event: 'Congé', description: `${leave.leave_type} - ${leave.status}` })),
      ...attendance.map((entry) => ({ date: `${entry.year}-${String(entry.month).padStart(2, '0')}-01`, event: 'Pointage mensuel', description: `${entry.month}/${entry.year} - ${entry.status}` })),
      ...payrolls.map((payroll) => ({ date: `${payroll.year}-${String(payroll.month).padStart(2, '0')}-01`, event: 'Paie', description: `${payroll.month}/${payroll.year} - ${payroll.status}` })),
    ].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return {
      ...row,
      current_contract: contracts[0] ?? null,
      contracts,
      advances,
      leaves,
      payrolls,
      attendance,
      latest_monthly_attendance: attendance[0] ?? null,
      documents,
      timeline,
      audit,
    };
  }

  async hrServices() {
    return this.queryOptionalRows(
      `SELECT *
       FROM hr_services
       WHERE organization_id = $1 AND deleted_at IS NULL
       ORDER BY LOWER(name) ASC, id ASC`,
      [this.context.organizationId()],
    );
  }

  async createHrService(body: Record<string, unknown>) {
    return this.createHrCatalogRow('hr_services', body);
  }

  async updateHrService(id: number, body: Record<string, unknown>) {
    return this.updateHrCatalogRow('hr_services', id, body);
  }

  async deactivateHrService(id: number) {
    return this.deactivateHrCatalogRow('hr_services', id);
  }

  async hrPositions() {
    return this.queryOptionalRows(
      `SELECT *
       FROM hr_positions
       WHERE organization_id = $1 AND deleted_at IS NULL
       ORDER BY LOWER(name) ASC, id ASC`,
      [this.context.organizationId()],
    );
  }

  async createHrPosition(body: Record<string, unknown>) {
    return this.createHrCatalogRow('hr_positions', body);
  }

  async updateHrPosition(id: number, body: Record<string, unknown>) {
    return this.updateHrCatalogRow('hr_positions', id, body);
  }

  async deactivateHrPosition(id: number) {
    return this.deactivateHrCatalogRow('hr_positions', id);
  }

  async deactivateEmployee(id: number) {
    const { rows } = await this.db.query(
      `UPDATE employees
       SET status = 'INACTIVE', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Employee');
  }

  async salaryAdvances() {
    const { rows } = await this.db.query(`
      SELECT sa.*, CONCAT(e.first_name, ' ', e.last_name) AS employee_name
      FROM salary_advances sa
      JOIN employees e ON e.id = sa.employee_id
      WHERE sa.organization_id = $1 AND sa.deleted_at IS NULL
      ORDER BY sa.advance_date DESC, sa.id DESC
    `, [this.context.organizationId()]);
    return rows;
  }

  async createSalaryAdvance(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO salary_advances (employee_id, amount, advance_date, reason, payment_method, reference, repayment_schedule, observations, status, created_by, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [
          body.employee_id,
          Number(body.amount ?? 0),
          body.advance_date ?? new Date().toISOString().slice(0, 10),
          body.reason ?? null,
          body.payment_method ?? null,
          body.reference ?? null,
          body.repayment_schedule ?? null,
          body.observations ?? null,
          body.workflow_required ? 'PENDING' : body.status ?? 'DRAFT',
          this.context.userId() ?? body.created_by ?? 1,
          this.context.organizationId(),
        ],
      );
      if (body.workflow_required) {
        const workflow = await this.createWorkflowInstanceInTransaction(client, {
          type: 'SALARY_ADVANCE_APPROVAL',
          entity_type: 'salary_advances',
          entity_id: rows[0].id,
          title: `Avance salaire #${rows[0].id}`,
          comment: body.reason ?? null,
        });
        await client.query('UPDATE salary_advances SET workflow_instance_id = $2 WHERE id = $1', [rows[0].id, workflow.id]);
        rows[0].workflow_instance_id = workflow.id;
      }
      return rows[0];
    });
  }

  async updateSalaryAdvanceStatus(id: number, status: string) {
    const { rows } = await this.db.query(
      `UPDATE salary_advances
       SET status = $3
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, this.context.organizationId(), status],
    );
    return requireRow(rows[0], 'Salary advance');
  }

  async paySalaryAdvance(id: number, reference?: string) {
    return this.db.transaction(async (client) => {
      const advance = await client.query(
        `SELECT sa.*, CONCAT(e.first_name, ' ', e.last_name) AS employee_name
         FROM salary_advances sa
         JOIN employees e ON e.id = sa.employee_id
         WHERE sa.id = $1 AND sa.organization_id = $2 AND sa.deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const row = requireRow(advance.rows[0], 'Salary advance');
      if (row.status === 'PAID') throw new BadRequestException('Cette avance est déjà payée');
      await this.ensureWorkflowApproved(client, row.workflow_instance_id);
      if (!['APPROVED', 'PENDING', 'DRAFT'].includes(row.status)) throw new BadRequestException('Cette avance ne peut pas être payée');
      const paid = await client.query(
        `UPDATE salary_advances SET status = 'PAID'
         WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [id, this.context.organizationId()],
      );
      await this.createCashMovementInTransaction(client, {
        type: 'OUT',
        category: 'SALARY_ADVANCE',
        amount: Number(row.amount),
        movement_date: new Date().toISOString().slice(0, 10),
        employee_id: row.employee_id,
        description: row.reason ?? `Avance sur salaire - ${row.employee_name}`,
        reference: reference ?? `ADV-${row.id}`,
      });
      return paid.rows[0];
    });
  }

  async leaves(start = '2000-01-01', end = '2999-12-31') {
    const { rows } = await this.db.query(
      `SELECT l.*, CONCAT(e.first_name, ' ', e.last_name) AS employee_name, e.job_title
       FROM leaves l
       JOIN employees e ON e.id = l.employee_id
       WHERE l.organization_id = $1 AND l.deleted_at IS NULL
         AND l.start_date <= $3::DATE AND l.end_date >= $2::DATE
       ORDER BY l.start_date DESC, l.id DESC`,
      [this.context.organizationId(), start, end],
    );
    return rows;
  }

  async createLeave(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO leaves (employee_id, start_date, end_date, leave_type, reason, attachment_file_name, observations, status, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          body.employee_id,
          body.start_date,
          body.end_date,
          body.leave_type,
          body.reason ?? null,
          body.attachment_file_name ?? null,
          body.observations ?? null,
          body.workflow_required ? 'PENDING' : body.status ?? 'PENDING',
          this.context.organizationId(),
        ],
      );
      if (body.workflow_required) {
        const workflow = await this.createWorkflowInstanceInTransaction(client, {
          type: 'LEAVE_APPROVAL',
          entity_type: 'leaves',
          entity_id: rows[0].id,
          title: `Demande congé #${rows[0].id}`,
          comment: body.reason ?? null,
        });
        await client.query('UPDATE leaves SET workflow_instance_id = $2 WHERE id = $1', [rows[0].id, workflow.id]);
        rows[0].workflow_instance_id = workflow.id;
      }
      return rows[0];
    });
  }

  async updateLeave(id: number, body: Record<string, unknown>) {
    return this.updateById('leaves', id, body, ['employee_id', 'start_date', 'end_date', 'leave_type', 'reason', 'attachment_file_name', 'observations', 'status']);
  }

  async updateLeaveStatus(id: number, status: string) {
    if (status === 'APPROVED') {
      const wf = await this.db.query('SELECT workflow_instance_id FROM leaves WHERE id = $1 AND organization_id = $2', [id, this.context.organizationId()]);
      await this.db.transaction((client) => this.ensureWorkflowApproved(client, wf.rows[0]?.workflow_instance_id));
    }
    const { rows } = await this.db.query(
      `UPDATE leaves
       SET status = $3
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, this.context.organizationId(), status],
    );
    return requireRow(rows[0], 'Leave');
  }

  async payrolls(filters: { month?: number; year?: number; department?: string; status?: string; employeeId?: number } = {}) {
    const { rows } = await this.db.query(
      `SELECT p.*,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS employee_name,
              e.job_title,
              e.department,
              e.employee_number
       FROM payrolls p
       JOIN employees e ON e.id = p.employee_id
       WHERE p.organization_id = $1 AND p.deleted_at IS NULL
         AND ($2::INT IS NULL OR p.month = $2)
         AND ($3::INT IS NULL OR p.year = $3)
         AND ($4::TEXT IS NULL OR e.department = $4)
         AND ($5::TEXT IS NULL OR p.status = $5)
         AND ($6::INT IS NULL OR p.employee_id = $6)
       ORDER BY p.year DESC, p.month DESC, e.last_name, e.first_name, p.id DESC`,
      [
        this.context.organizationId(),
        filters.month ?? null,
        filters.year ?? null,
        filters.department ?? null,
        filters.status ?? null,
        filters.employeeId ?? null,
      ],
    );
    return rows;
  }

  async payrollDetail(id: number) {
    const organizationId = this.context.organizationId();
    const primary = await this.tryPayrollDetailQuery(
      `SELECT p.*,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS employee_name,
              e.employee_number,
              e.department,
              e.job_title
       FROM payrolls p
       JOIN employees e ON e.id = p.employee_id
       WHERE p.id = $1 AND p.organization_id = $2 AND p.deleted_at IS NULL`,
      [id, organizationId],
    );
    if (primary.length) {
      return requireRow(primary[0], 'Payroll');
    }
    const fallback = await this.tryPayrollDetailQuery(
      `SELECT p.*,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS employee_name,
              e.employee_number,
              e.department,
              e.job_title
       FROM payrolls p
       JOIN employees e ON e.id = p.employee_id
       WHERE p.id = $1`,
      [id],
    );
    return requireRow(fallback[0], 'Payroll');
  }

  async generatePayroll(body: Record<string, unknown>) {
    const month = this.normalizeMonth(body.month);
    const year = this.normalizeYear(body.year);
    const employeeId = body.employee_id ? Number(body.employee_id) : null;
    const organizationId = this.context.organizationId();
    return this.db.transaction(async (client) => {
      const attendance = await client.query(
        `SELECT ema.*,
                e.monthly_salary,
                e.transport_allowance,
                e.other_expenses,
                e.employee_number,
                e.department,
                e.job_title,
                CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS employee_name
         FROM employee_monthly_attendance ema
         JOIN employees e ON e.id = ema.employee_id
         WHERE ema.organization_id = $1
           AND ema.deleted_at IS NULL
           AND ema.month = $2
           AND ema.year = $3
           AND ema.status = 'VALIDATED'
           AND ($4::INT IS NULL OR ema.employee_id = $4)
           AND e.deleted_at IS NULL
         ORDER BY e.last_name, e.first_name`,
        [organizationId, month, year, employeeId],
      );
      if (!attendance.rows.length) {
        throw new BadRequestException('Aucun pointage mensuel validé pour cette période.');
      }

      const generated: Record<string, unknown>[] = [];
      for (const entry of attendance.rows) {
        const existing = await client.query(
          `SELECT id, status
           FROM payrolls
           WHERE organization_id = $1 AND employee_id = $2 AND month = $3 AND year = $4 AND deleted_at IS NULL`,
          [organizationId, entry.employee_id, month, year],
        );
        if (existing.rows[0] && ['VALIDATED', 'PAID'].includes(String(existing.rows[0].status))) {
          generated.push(existing.rows[0]);
          continue;
        }

        const baseSalary = Number(entry.monthly_salary ?? 0);
        const transportAllowance = Number(entry.transport_allowance ?? 0);
        const otherExpenses = Number(entry.other_expenses ?? 0);
        const gross = baseSalary + transportAllowance + otherExpenses;
        if (Number(entry.working_days ?? 0) <= 0) {
          throw new BadRequestException(`Jours ouvrables invalides pour ${entry.employee_name}.`);
        }
        if (gross <= 0) {
          throw new BadRequestException(`Salaire mensuel manquant pour ${entry.employee_name}.`);
        }
        const advancesTotal = await this.monthlyAdvanceTotal(client, Number(entry.employee_id), month, year);
        const metrics = this.calculateMonthlyAttendanceMetrics(
          gross,
          Number(entry.working_days ?? 0),
          Number(entry.unjustified_absence_days ?? 0),
          advancesTotal,
        );
        const bonusAmount = Number(body.bonus_amount ?? 0);
        const overtimeAmount = Number(body.overtime_amount ?? 0);
        const deductionsTotal = Number(entry.absence_deduction ?? metrics.absenceDeduction);
        const netSalary = Math.max(gross - deductionsTotal - advancesTotal + bonusAmount + overtimeAmount, 0);

        const { rows } = await client.query(
          `INSERT INTO payrolls (
             employee_id, employee_monthly_attendance_id, month, year,
             gross_salary, base_salary, transport_allowance, other_expenses,
             daily_salary, working_days, present_days, paid_leave_days, sick_days,
             unjustified_absence_days, late_count, overtime_hours, advances_total, deductions_total,
             absence_deduction, bonus_amount, net_salary, status, organization_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
           ON CONFLICT (organization_id, employee_id, year, month) WHERE deleted_at IS NULL
           DO UPDATE SET employee_monthly_attendance_id = EXCLUDED.employee_monthly_attendance_id,
                         gross_salary = EXCLUDED.gross_salary,
                         base_salary = EXCLUDED.base_salary,
                         transport_allowance = EXCLUDED.transport_allowance,
                         other_expenses = EXCLUDED.other_expenses,
                         daily_salary = EXCLUDED.daily_salary,
                         working_days = EXCLUDED.working_days,
                         present_days = EXCLUDED.present_days,
                         paid_leave_days = EXCLUDED.paid_leave_days,
                         sick_days = EXCLUDED.sick_days,
                         unjustified_absence_days = EXCLUDED.unjustified_absence_days,
                         late_count = EXCLUDED.late_count,
                         overtime_hours = EXCLUDED.overtime_hours,
                         advances_total = EXCLUDED.advances_total,
                         deductions_total = EXCLUDED.deductions_total,
                         absence_deduction = EXCLUDED.absence_deduction,
                         bonus_amount = EXCLUDED.bonus_amount,
                         net_salary = EXCLUDED.net_salary,
                         status = CASE WHEN payrolls.status IN ('VALIDATED', 'PAID') THEN payrolls.status ELSE EXCLUDED.status END,
                         updated_at = NOW()
           RETURNING *`,
          [
            entry.employee_id,
            entry.id,
            month,
            year,
            gross,
            baseSalary,
            transportAllowance,
            otherExpenses,
            metrics.dailySalary,
            entry.working_days,
            entry.present_days,
            entry.paid_leave_days,
            entry.sick_days,
            entry.unjustified_absence_days,
            entry.late_count,
            entry.overtime_hours,
            advancesTotal,
            deductionsTotal,
            deductionsTotal,
            bonusAmount,
            Number(netSalary.toFixed(2)),
            body.status ?? 'DRAFT',
            organizationId,
          ],
        );
        generated.push(rows[0]);
      }

      return employeeId ? generated[0] : generated;
    });
  }

  async updatePayrollStatus(id: number, status: string) {
    const { rows } = await this.db.query(
      `UPDATE payrolls
       SET status = $3
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, this.context.organizationId(), status],
    );
    return requireRow(rows[0], 'Payroll');
  }

  async payPayroll(id: number, reference?: string) {
    return this.db.transaction(async (client) => {
      const payroll = await client.query(
        `SELECT p.*, CONCAT(e.first_name, ' ', e.last_name) AS employee_name
         FROM payrolls p
         JOIN employees e ON e.id = p.employee_id
         WHERE p.id = $1 AND p.organization_id = $2 AND p.deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const row = requireRow(payroll.rows[0], 'Payroll');
      if (row.status === 'PAID') throw new BadRequestException('Cette paie est déjà payée');
      if (!['VALIDATED', 'DRAFT'].includes(row.status)) throw new BadRequestException('Cette paie ne peut pas être payée');
      const paid = await client.query(
        `UPDATE payrolls SET status = 'PAID', payment_date = CURRENT_DATE
         WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [id, this.context.organizationId()],
      );
      await this.createCashMovementInTransaction(client, {
        type: 'OUT',
        category: 'SALARY_PAYMENT',
        amount: Number(row.net_salary),
        movement_date: new Date().toISOString().slice(0, 10),
        employee_id: row.employee_id,
        description: `Paiement salaire ${row.month}/${row.year} - ${row.employee_name}`,
        reference: reference ?? `PAY-${row.id}`,
      });
      return paid.rows[0];
    });
  }

  async openCash(body: Record<string, unknown>) {
    const exists = await this.db.query(`SELECT id FROM cash_sessions WHERE status = 'OPEN' AND organization_id = $1 AND deleted_at IS NULL LIMIT 1`, [
      this.context.organizationId(),
    ]);
    if (exists.rows[0]) throw new ConflictException('Une caisse est deja ouverte');
    try {
      return await this.insert('cash_sessions', { opened_by: this.context.userId() ?? 1, opening_balance: 0, status: 'OPEN', ...body }, [
        'opened_by',
        'opening_balance',
        'status',
      ]);
    } catch (error: any) {
      if (error?.code === '23505' && String(error?.message ?? '').includes('cash_one_open_session')) {
        throw new ConflictException('Une caisse est deja ouverte');
      }
      throw error;
    }
  }

  async closeCash(closingBalance: number) {
    return this.db.transaction(async (client) => {
      const session = await this.openSession(client);
      const totals = await client.query(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE 0 END), 0)::NUMERIC(12,2) AS total_in,
           COALESCE(SUM(CASE WHEN type = 'OUT' THEN amount ELSE 0 END), 0)::NUMERIC(12,2) AS total_out
         FROM cash_movements
         WHERE cash_session_id = $1
           AND organization_id = $2
           AND deleted_at IS NULL
           AND category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')`,
        [session.id, this.context.organizationId()],
      );
      const expected = Number(session.opening_balance) + Number(totals.rows[0].total_in) - Number(totals.rows[0].total_out);
      const { rows } = await client.query(
        `UPDATE cash_sessions
         SET status = 'CLOSED', closed_by = $4, closed_at = NOW(),
             closing_balance = $2::NUMERIC, expected_balance = $3::NUMERIC, difference_amount = $2::NUMERIC - $3::NUMERIC
         WHERE id = $1 RETURNING *`,
        [session.id, closingBalance, expected, this.context.userId() ?? 1],
      );
      return rows[0];
    });
  }

  async createCashMovement(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const sourceRegister = String(body.source_register ?? 'MAIN_CASH').trim().toUpperCase();
      if (sourceRegister === 'BANK') {
        return this.createBankExpenseInTransaction(client, body);
      }
      if (body.workflow_required) {
        return this.createWorkflowInstanceInTransaction(client, {
          type: 'EXPENSE_APPROVAL',
          entity_type: 'cash_movements',
          entity_id: null,
          title: `Demande dépense ${body.category ?? 'caisse'} - ${Number(body.amount ?? 0)}`,
          comment: body.description ?? body.notes ?? null,
        });
      }
      await this.ensureWorkflowApproved(client, body.workflow_instance_id);
      return this.createCashMovementInTransaction(client, body);
    });
  }

  async createInvoicePaymentMovement(client: PoolClient, paymentId: number, invoiceId: number, amount: number, reference?: string | null, options: { currency?: string; exchangeRateUsed?: number | null; exchangeRateDate?: string | null; equivalentUsd?: number | null } = {}) {
    const session = await this.openSession(client);
    const invoice = await client.query('SELECT tenant_id FROM invoices WHERE id = $1 AND organization_id = $2', [invoiceId, this.context.organizationId()]);
    await client.query(
      `INSERT INTO cash_movements (cash_session_id, type, category, amount, movement_date, payment_id, invoice_id, tenant_id, description, reference, currency, exchange_rate_used, exchange_rate_date, equivalent_usd, created_by, organization_id)
       VALUES ($1, 'IN', 'INVOICE_PAYMENT', $2, CURRENT_DATE, $3, $4, $5, 'Paiement facture', $6, $7, $8, $9, $10, $11, $12)`,
      [
        session.id,
        amount,
        paymentId,
        invoiceId,
        invoice.rows[0]?.tenant_id ?? null,
        reference ?? null,
        options.currency ?? 'USD',
        options.exchangeRateUsed ?? null,
        options.exchangeRateDate ?? null,
        options.equivalentUsd ?? amount,
        this.context.userId() ?? 1,
        this.context.organizationId(),
      ],
    );
  }

  async createInvoicePaymentVentilation(client: PoolClient, args: {
    paymentId: number;
    primaryInvoiceId: number;
    paymentDate: string;
    paymentMethod: string;
    reference?: string | null;
    amountUsd: number;
    amountCdf: number;
    cdfEquivalentUsd: number;
    exchangeRateUsed?: number | null;
    exchangeRateDate?: string | null;
  }) {
    const organizationId = this.context.organizationId();
    // CATALYSE / Magic: syndic is analytical only; physical cash is unified.
    if (![1, 5].includes(organizationId)) await this.ensureSyndicCashSchema(client);
    const allocationResult = await client.query(
      `SELECT pa.invoice_id,
              pa.amount::FLOAT AS allocated_amount,
              i.tenant_id,
              COALESCE(lines.total_amount, i.total, 0)::FLOAT AS invoice_amount,
              COALESCE(lines.syndic_amount, 0)::FLOAT AS syndic_amount
       FROM payment_allocations pa
       JOIN invoices i
         ON i.id = pa.invoice_id
        AND i.organization_id = pa.organization_id
        AND i.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(ii.amount), 0) AS total_amount,
                COALESCE(SUM(
                  CASE
                    WHEN UPPER(TRIM(COALESCE(ii.item_type, ''))) = 'SYNDIC'
                      OR UPPER(TRIM(COALESCE(ii.description, ''))) LIKE 'SYNDIC%'
                    THEN ii.amount ELSE 0
                  END
                ), 0) AS syndic_amount
         FROM invoice_items ii
         WHERE ii.invoice_id = i.id
           AND ii.organization_id = i.organization_id
           AND ii.deleted_at IS NULL
       ) lines ON TRUE
       WHERE pa.payment_id = $1
         AND pa.organization_id = $2
         AND pa.deleted_at IS NULL
       ORDER BY pa.id`,
      [args.paymentId, organizationId],
    );
    const breakdown = allocationResult.rows.map((row) => {
      const invoiceAmount = Number(row.invoice_amount ?? 0);
      const syndicAmount = Number(row.syndic_amount ?? 0);
      const allocatedAmount = Number(row.allocated_amount ?? 0);
      const syndicRatio = invoiceAmount > 0 ? Math.min(Math.max(syndicAmount / invoiceAmount, 0), 1) : 0;
      return {
        invoice_id: Number(row.invoice_id),
        allocated_amount: allocatedAmount,
        syndic_ratio: Number(syndicRatio.toFixed(8)),
        syndic_equivalent_usd: Number((allocatedAmount * syndicRatio).toFixed(2)),
        tenant_id: Number(row.tenant_id ?? 0) || null,
      };
    });
    const allocationTotal = breakdown.reduce((sum, row) => sum + row.allocated_amount, 0);
    const syndicEquivalentTotal = breakdown.reduce((sum, row) => sum + row.syndic_equivalent_usd, 0);
    const syndicRatio = allocationTotal > 0
      ? Math.min(Math.max(syndicEquivalentTotal / allocationTotal, 0), 1)
      : 0;
    const tenantId = breakdown.find((row) => row.tenant_id)?.tenant_id ?? null;
    const treasuryLocation = args.paymentMethod === 'BANK' ? 'BANK' : 'MAIN_CASH';

    const currencies = [
      { currency: 'USD', amount: args.amountUsd, equivalentUsd: args.amountUsd },
      { currency: 'CDF', amount: args.amountCdf, equivalentUsd: args.cdfEquivalentUsd },
    ].filter((entry) => entry.amount > 0);

    for (const entry of currencies) {
      const syndicAmount = Number((entry.amount * syndicRatio).toFixed(2));
      const syndicEquivalentUsd = Number((entry.equivalentUsd * syndicRatio).toFixed(2));
      const rentAmount = Number((entry.amount - syndicAmount).toFixed(2));
      const rentEquivalentUsd = Number((entry.equivalentUsd - syndicEquivalentUsd).toFixed(2));

      const unifiedCash = organizationId === 1 || organizationId === 5;
      const cashAmount = unifiedCash ? entry.amount : rentAmount;
      const cashEquivalentUsd = unifiedCash ? entry.equivalentUsd : rentEquivalentUsd;
      if (args.paymentMethod !== 'BANK' && cashAmount > 0) {
        await this.createInvoicePaymentMovement(client, args.paymentId, args.primaryInvoiceId, cashAmount, args.reference, {
          currency: entry.currency,
          exchangeRateUsed: entry.currency === 'CDF' ? args.exchangeRateUsed : null,
          exchangeRateDate: entry.currency === 'CDF' ? args.exchangeRateDate : null,
          equivalentUsd: cashEquivalentUsd,
        });
        await client.query(
          `UPDATE cash_movements
           SET movement_date = $2,
               description = $5
           WHERE payment_id = $1
             AND organization_id = $3
             AND currency = $4
             AND deleted_at IS NULL`,
          [args.paymentId, args.paymentDate, organizationId, entry.currency, unifiedCash ? 'Paiement facture (loyer et syndic)' : 'Paiement loyer (hors syndic)'],
        );
      }

      if (!unifiedCash && syndicAmount > 0) {
        await client.query(
          `INSERT INTO syndic_cash_movements (
             organization_id, type, movement_type, amount, currency, equivalent_usd,
             exchange_rate_used, exchange_rate_date, movement_date, payment_id, invoice_id,
             tenant_id, payment_method, treasury_location, reference, description,
             allocation_breakdown, created_by
           ) VALUES (
             $1, 'IN', 'SYNDIC_PAYMENT', $2, $3, $4,
             $5, $6, $7, $8, $9,
             $10, $11, $12, $13, 'Paiement syndic',
             $14::JSONB, $15
           )`,
          [
            organizationId,
            syndicAmount,
            entry.currency,
            syndicEquivalentUsd,
            entry.currency === 'CDF' ? args.exchangeRateUsed ?? null : null,
            entry.currency === 'CDF' ? args.exchangeRateDate ?? null : null,
            args.paymentDate,
            args.paymentId,
            args.primaryInvoiceId,
            tenantId,
            args.paymentMethod,
            treasuryLocation,
            args.reference ?? null,
            JSON.stringify(breakdown),
            this.context.userId() ?? 1,
          ],
        );
      }
    }

    return {
      syndic_ratio: Number(syndicRatio.toFixed(8)),
      syndic_equivalent_usd: Number((args.amountUsd * syndicRatio + args.cdfEquivalentUsd * syndicRatio).toFixed(2)),
    };
  }

  async cashExpenseCategories() {
    try {
      return await this.findAll('cash_expense_categories', 'name');
    } catch (error) {
      this.handleCashExpenseCategorySchemaError(error);
      throw error;
    }
  }

  async createCashExpenseCategory(body: Record<string, unknown>) {
    const payload = this.normalizeCashExpenseCategoryPayload(body);
    try {
      return await this.insert('cash_expense_categories', payload, ['code', 'name', 'description', 'status']);
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException('Une catégorie de dépense avec ce code ou ce nom existe déjà.');
      }
      this.handleCashExpenseCategorySchemaError(error);
      throw error;
    }
  }

  async updateCashExpenseCategory(id: number, body: Record<string, unknown>) {
    const payload = this.normalizeCashExpenseCategoryPayload(body);
    try {
      const { rows } = await this.db.query(
        `UPDATE cash_expense_categories
         SET code = $2,
             name = $3,
             description = $4,
             status = $5,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $6 AND deleted_at IS NULL
         RETURNING *`,
        [id, payload.code, payload.name, payload.description, payload.status, this.context.organizationId()],
      );
      return requireRow(rows[0], 'Cash expense category');
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException('Une catégorie de dépense avec ce code ou ce nom existe déjà.');
      }
      this.handleCashExpenseCategorySchemaError(error);
      throw error;
    }
  }

  async cashMovements() {
    const hasShareholderSchema = await this.hasShareholderPayoutSchema();
    const supportsStockPurchaseId = await this.columnExists('cash_movements', 'stock_purchase_id');
    const shareholderSelect = hasShareholderSchema
      ? `,
             spl.id AS shareholder_payout_line_id,
             spl.batch_id AS shareholder_batch_id,
             spl.shareholder_id,
             sh.display_name AS shareholder_name`
      : `,
             NULL::INT AS shareholder_payout_line_id,
             NULL::INT AS shareholder_batch_id,
             NULL::INT AS shareholder_id,
             NULL::VARCHAR AS shareholder_name`;
    const shareholderJoin = hasShareholderSchema
      ? `
      LEFT JOIN shareholder_payout_lines spl ON spl.cash_movement_id = cm.id AND spl.organization_id = cm.organization_id AND spl.deleted_at IS NULL
      LEFT JOIN shareholders sh ON sh.id = spl.shareholder_id AND sh.organization_id = spl.organization_id`
      : '';
    const { rows } = await this.db.query(`
      SELECT cm.*, cs.status AS session_status,
             COALESCE(cm.invoice_id, p.invoice_id) AS invoice_id,
             COALESCE(i.invoice_number, pi.invoice_number) AS invoice_number,
             CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(NULLIF(BTRIM(COALESCE(t.company_name, '')), ''), CONCAT(t.first_name, ' ', t.last_name))
                  ELSE CONCAT(t.first_name, ' ', t.last_name)
             END AS tenant_name,
             CONCAT(e.first_name, ' ', e.last_name) AS employee_name
             ${shareholderSelect},
             FALSE AS is_locked,
             NULL::VARCHAR AS locked_reason
      FROM cash_movements cm
      JOIN cash_sessions cs ON cs.id = cm.cash_session_id
      LEFT JOIN payments p ON p.id = cm.payment_id AND p.organization_id = cm.organization_id
      LEFT JOIN invoices i ON i.id = cm.invoice_id
      LEFT JOIN invoices pi ON pi.id = p.invoice_id
      LEFT JOIN tenants t ON t.id = cm.tenant_id
      LEFT JOIN employees e ON e.id = cm.employee_id
      ${shareholderJoin}
      WHERE cm.organization_id = $1
        AND cm.deleted_at IS NULL
        AND cm.category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')
      ORDER BY cm.movement_date DESC, cm.id DESC
    `, [this.context.organizationId()]);
    return rows;
  }

  async cashMovementDetail(id: number) {
    const hasShareholderSchema = await this.hasShareholderPayoutSchema();
    const supportsStockPurchaseId = await this.columnExists('cash_movements', 'stock_purchase_id');
    const shareholderSelect = hasShareholderSchema
      ? `,
              spl.id AS shareholder_payout_line_id,
              spl.batch_id AS shareholder_batch_id,
              spl.shareholder_id,
              sh.display_name AS shareholder_name`
      : `,
              NULL::INT AS shareholder_payout_line_id,
              NULL::INT AS shareholder_batch_id,
              NULL::INT AS shareholder_id,
              NULL::VARCHAR AS shareholder_name`;
    const shareholderJoin = hasShareholderSchema
      ? `
       LEFT JOIN shareholder_payout_lines spl ON spl.cash_movement_id = cm.id AND spl.organization_id = cm.organization_id AND spl.deleted_at IS NULL
       LEFT JOIN shareholders sh ON sh.id = spl.shareholder_id AND sh.organization_id = spl.organization_id`
      : '';
    const { rows } = await this.db.query(
      `SELECT cm.*, cs.status AS session_status, cs.opened_at, cs.closed_at, cs.opening_balance, cs.closing_balance,
              COALESCE(cm.invoice_id, p.invoice_id) AS invoice_id,
              cs.expected_balance, cs.difference_amount,
              COALESCE(i.invoice_number, pi.invoice_number) AS invoice_number,
              COALESCE(i.total, pi.total) AS invoice_total, COALESCE(i.status, pi.status) AS invoice_status,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(NULLIF(BTRIM(COALESCE(t.company_name, '')), ''), CONCAT(t.first_name, ' ', t.last_name))
                   ELSE CONCAT(t.first_name, ' ', t.last_name)
              END AS tenant_name,
              t.phone AS tenant_phone, t.email AS tenant_email,
              CONCAT(e.first_name, ' ', e.last_name) AS employee_name,
              u.number AS unit_number, b.name AS building_name
              ${shareholderSelect},
              FALSE AS is_locked,
              NULL::VARCHAR AS locked_reason,
              al.action AS audit_action, al.created_at AS audit_date, al.metadata AS audit_metadata
       FROM cash_movements cm
       JOIN cash_sessions cs ON cs.id = cm.cash_session_id
       LEFT JOIN payments p ON p.id = cm.payment_id AND p.organization_id = cm.organization_id
       LEFT JOIN invoices i ON i.id = cm.invoice_id
       LEFT JOIN invoices pi ON pi.id = p.invoice_id
       LEFT JOIN tenants t ON t.id = cm.tenant_id
       LEFT JOIN employees e ON e.id = cm.employee_id
       LEFT JOIN units u ON u.id = COALESCE(i.unit_id, pi.unit_id)
       LEFT JOIN buildings b ON b.id = COALESCE(i.building_id, pi.building_id, u.building_id)
       ${shareholderJoin}
       LEFT JOIN LATERAL (
         SELECT action, created_at, metadata
         FROM audit_logs
         WHERE organization_id = $2 AND resource = 'cash' AND resource_id = cm.id::TEXT
         ORDER BY created_at DESC
         LIMIT 1
       ) al ON TRUE
       WHERE cm.id = $1
         AND cm.organization_id = $2
         AND cm.deleted_at IS NULL
         AND cm.category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')`,
      [id, this.context.organizationId()],
    );
    const movement = requireRow(rows[0], 'Cash movement');
    const editPolicy = await this.resolveCashMovementEditPolicy(movement as Record<string, unknown>);
    const timeline = await this.db.query(
      `SELECT id, created_at AS date, action, resource, method, path, status_code, metadata
       FROM audit_logs
       WHERE organization_id = $1 AND resource = 'cash' AND resource_id = $2::TEXT
       ORDER BY created_at DESC`,
      [this.context.organizationId(), String(id)],
    );
    const documents = [
      { name: 'Reçu PDF', exists: true, detail: `Mouvement_${movement.id}.pdf` },
      {
        name: 'Pièce jointe',
        exists: Boolean((movement as Record<string, unknown>).attachment_file_name),
        detail: String((movement as Record<string, unknown>).attachment_file_name ?? 'Non disponible'),
      },
      { name: 'QR Code', exists: true, detail: 'Placeholder' },
      { name: 'Code barre', exists: true, detail: 'Placeholder' },
    ];
    return {
      ...movement,
      editable: editPolicy.editable,
      edit_block_reason: editPolicy.reason,
      edit_source_type: editPolicy.sourceType,
      edit_source_id: editPolicy.sourceId,
      edit_source_route: editPolicy.sourceRoute,
      edit_source_label: editPolicy.sourceLabel,
      timeline: timeline.rows,
      documents,
      history: timeline.rows,
    };
  }

  async updateCashMovement(id: number, body: Record<string, unknown>) {
    if (!this.hasPermission('cash.update')) {
      throw new ForbiddenException('Permission requise pour modifier un mouvement de caisse.');
    }

    const reason = String(body.reason ?? body.modification_reason ?? '').trim();
    if (!reason) {
      throw new BadRequestException('Le motif de modification est obligatoire.');
    }

    return this.db.transaction(async (client) => {
      const movementResult = await client.query(
        `SELECT cm.*, cs.status AS session_status
         FROM cash_movements cm
         JOIN cash_sessions cs ON cs.id = cm.cash_session_id
         WHERE cm.id = $1
           AND cm.organization_id = $2
           AND cm.deleted_at IS NULL
         FOR UPDATE`,
        [id, this.context.organizationId()],
      );
      const movement = requireRow(movementResult.rows[0], 'Cash movement') as Record<string, unknown>;
      const policy = await this.resolveCashMovementEditPolicy(movement);

      if (!policy.editable) {
        throw new ConflictException({
          code: 'CASH_MOVEMENT_DIRECT_EDIT_FORBIDDEN',
          message: policy.reason ?? 'La modification directe de ce mouvement de caisse est interdite.',
          sourceType: policy.sourceType,
          sourceId: policy.sourceId,
          sourceRoute: policy.sourceRoute,
          sourceLabel: policy.sourceLabel,
        });
      }

      const originalCurrency = String(movement.currency ?? 'USD').toUpperCase();
      const nextCurrency = body.currency === undefined
        ? originalCurrency
        : String(body.currency ?? '').trim().toUpperCase();
      if (!['USD', 'CDF'].includes(nextCurrency)) {
        throw new BadRequestException('Devise invalide. Utilisez USD ou CDF.');
      }
      if (nextCurrency !== originalCurrency) {
        throw new BadRequestException('Le changement de devise est interdit pour préserver la cohérence des agrégats.');
      }

      const nextAmount = body.amount === undefined ? Number(movement.amount ?? 0) : Number(body.amount ?? 0);
      if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
        throw new BadRequestException('Le montant doit être supérieur à zéro.');
      }

      const nextDate = body.movement_date === undefined
        ? String(movement.movement_date ?? '').slice(0, 10)
        : String(body.movement_date ?? '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
        throw new BadRequestException('Date de mouvement invalide.');
      }

      const nextCategory = body.category === undefined
        ? String(movement.category ?? '').trim()
        : String(body.category ?? '').trim();
      if (!nextCategory) {
        throw new BadRequestException('La catégorie est obligatoire.');
      }

      const nextExchangeRate = nextCurrency === 'CDF'
        ? Number(body.exchange_rate_used === undefined ? movement.exchange_rate_used ?? 0 : body.exchange_rate_used)
        : null;
      if (nextCurrency === 'CDF' && (!Number.isFinite(nextExchangeRate) || Number(nextExchangeRate) <= 0)) {
        throw new BadRequestException('Le taux de change est obligatoire pour un mouvement en CDF.');
      }

      const nextEquivalentUsd = nextCurrency === 'CDF'
        ? Number((nextAmount / Number(nextExchangeRate)).toFixed(2))
        : nextAmount;

      const updateSets = [
        'label = $1',
        'category = $2',
        'amount = $3',
        'movement_date = $4',
        'supplier = $5',
        'description = $6',
        'reference = $7',
        'attachment_file_name = $8',
        'attachment_file_url = $9',
      ];
      const updateValues: unknown[] = [
        body.label === undefined ? movement.label ?? null : String(body.label ?? '').trim() || null,
        nextCategory,
        nextAmount,
        nextDate,
        body.supplier === undefined ? movement.supplier ?? null : String(body.supplier ?? '').trim() || null,
        body.description === undefined ? movement.description ?? null : String(body.description ?? '').trim() || null,
        body.reference === undefined ? movement.reference ?? null : String(body.reference ?? '').trim() || null,
        body.attachment_file_name === undefined ? movement.attachment_file_name ?? null : String(body.attachment_file_name ?? '').trim() || null,
        body.attachment_file_url === undefined ? movement.attachment_file_url ?? null : String(body.attachment_file_url ?? '').trim() || null,
      ];

      if (await this.columnExists('cash_movements', 'currency')) {
        updateValues.push(nextCurrency);
        updateSets.push(`currency = $${updateValues.length}`);
      }
      if (await this.columnExists('cash_movements', 'exchange_rate_used')) {
        updateValues.push(nextCurrency === 'CDF' ? Number(nextExchangeRate) : null);
        updateSets.push(`exchange_rate_used = $${updateValues.length}`);
      }
      if (await this.columnExists('cash_movements', 'exchange_rate_date')) {
        const nextExchangeDate = nextCurrency === 'CDF'
          ? (body.exchange_rate_date === undefined
              ? movement.exchange_rate_date ?? nextDate
              : String(body.exchange_rate_date ?? '').trim() || nextDate)
          : null;
        updateValues.push(nextExchangeDate);
        updateSets.push(`exchange_rate_date = $${updateValues.length}`);
      }
      if (await this.columnExists('cash_movements', 'equivalent_usd')) {
        updateValues.push(nextEquivalentUsd);
        updateSets.push(`equivalent_usd = $${updateValues.length}`);
      }

      updateValues.push(id, this.context.organizationId());
      const updatedResult = await client.query(
        `UPDATE cash_movements
         SET ${updateSets.join(', ')}
         WHERE id = $${updateValues.length - 1}
           AND organization_id = $${updateValues.length}
           AND deleted_at IS NULL
         RETURNING *`,
        updateValues,
      );
      const updated = requireRow(updatedResult.rows[0], 'Cash movement');

      await client.query(
        `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
         VALUES ($1, $2, $3, 'cash', $4, 'PATCH', $5, 200, $6::JSONB)`,
        [
          this.context.organizationId(),
          this.context.userId() ?? null,
          'CASH_MOVEMENT_UPDATED',
          String(id),
          `/api/cash/movements/${id}`,
          JSON.stringify({
            reason,
            before: {
              label: movement.label ?? null,
              category: movement.category ?? null,
              amount: movement.amount ?? null,
              currency: movement.currency ?? originalCurrency,
              movement_date: movement.movement_date ?? null,
              supplier: movement.supplier ?? null,
              reference: movement.reference ?? null,
              description: movement.description ?? null,
              attachment_file_name: movement.attachment_file_name ?? null,
              exchange_rate_used: movement.exchange_rate_used ?? null,
              exchange_rate_date: movement.exchange_rate_date ?? null,
              equivalent_usd: movement.equivalent_usd ?? null,
            },
            after: {
              label: updated.label ?? null,
              category: updated.category ?? null,
              amount: updated.amount ?? null,
              currency: updated.currency ?? nextCurrency,
              movement_date: updated.movement_date ?? null,
              supplier: updated.supplier ?? null,
              reference: updated.reference ?? null,
              description: updated.description ?? null,
              attachment_file_name: updated.attachment_file_name ?? null,
              exchange_rate_used: updated.exchange_rate_used ?? null,
              exchange_rate_date: updated.exchange_rate_date ?? null,
              equivalent_usd: updated.equivalent_usd ?? null,
            },
          }),
        ],
      );

      return this.cashMovementDetail(id);
    });
  }

  async trashedCashMovements() {
    const { rows } = await this.db.query(
      `SELECT cm.id,
              cm.type,
              cm.category,
              cm.amount,
              cm.currency,
              cm.movement_date,
              cm.reference,
              cm.payment_id,
              COALESCE(cm.invoice_id, p.invoice_id) AS invoice_id,
              COALESCE(i.invoice_number, pi.invoice_number) AS invoice_number,
              cm.deleted_at,
              cm.deletion_reason,
              cm.organization_id,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS deleted_by_name,
              CASE
                WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name
       FROM cash_movements cm
       LEFT JOIN payments p ON p.id = cm.payment_id AND p.organization_id = cm.organization_id
       LEFT JOIN invoices i ON i.id = cm.invoice_id
       LEFT JOIN invoices pi ON pi.id = p.invoice_id
       LEFT JOIN tenants t ON t.id = COALESCE(i.tenant_id, pi.tenant_id, cm.tenant_id)
       LEFT JOIN app_users u ON u.id = cm.deleted_by
       WHERE cm.organization_id = $1
         AND cm.deleted_at IS NOT NULL
       ORDER BY cm.deleted_at DESC, cm.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async deleteCashMovement(id: number, body?: Record<string, unknown>) {
    if (!this.hasPermission('cash_movements.delete')) {
      throw new ForbiddenException('Permission requise pour supprimer un mouvement de caisse.');
    }
    const deletionReason = String(body?.reason ?? '').trim();
    if (!deletionReason) {
      throw new BadRequestException('Le motif de suppression est obligatoire.');
    }
    const supportsStockPurchaseId = await this.columnExists('cash_movements', 'stock_purchase_id');
    const supportsMaintenanceExpenseId = await this.columnExists('cash_movements', 'maintenance_expense_id');
    const supportsStockPurchasePaymentId = await this.columnExists('cash_movements', 'stock_purchase_payment_id');
    const supportsTreasuryTransferId = await this.columnExists('cash_movements', 'treasury_transfer_id');
    const supportsTenantCreditId = await this.columnExists('cash_movements', 'tenant_credit_id');
    const supportsShareholderPayoutLineId = await this.columnExists('cash_movements', 'shareholder_payout_line_id');
    const supportsCashExpenseCategories = await this.tableExists('cash_expense_categories');
    const hasShareholderSchema = await this.hasShareholderPayoutSchema();
    const supportsShareholderTrash = hasShareholderSchema
      && (await this.columnExists('shareholder_payout_lines', 'deleted_at'))
      && (await this.columnExists('shareholder_payout_batches', 'deleted_at'));
    this.logger.log(
      `cash delete requested | requestedCashMovementId=${id} organizationId=${this.context.organizationId()} supportsShareholderTrash=${supportsShareholderTrash}`,
    );
    return this.db.transaction(async (client) => {
      const movementResult = await client.query(
        `SELECT id, type, payment_id, invoice_id, category, piece_number, amount, currency, reference, movement_date, organization_id, deleted_at
                ${supportsStockPurchaseId ? ', stock_purchase_id' : ', NULL::INT AS stock_purchase_id'}
                ${supportsMaintenanceExpenseId ? ', maintenance_expense_id' : ', NULL::INT AS maintenance_expense_id'}
                ${supportsStockPurchasePaymentId ? ', stock_purchase_payment_id' : ', NULL::INT AS stock_purchase_payment_id'}
                ${supportsTreasuryTransferId ? ', treasury_transfer_id' : ', NULL::INT AS treasury_transfer_id'}
                ${supportsTenantCreditId ? ', tenant_credit_id' : ', NULL::INT AS tenant_credit_id'}
                ${supportsShareholderPayoutLineId ? ', shareholder_payout_line_id' : ', NULL::INT AS shareholder_payout_line_id'}
         FROM cash_movements
         WHERE id = $1
           AND organization_id = $2
           AND deleted_at IS NULL
         FOR UPDATE`,
        [id, this.context.organizationId()],
      );
      this.logger.log(
        `cash delete lookup | requestedCashMovementId=${id} organizationId=${this.context.organizationId()} movementFound=${Boolean(movementResult.rows[0])}`,
      );
      const movement = requireRow(movementResult.rows[0], 'Cash movement') as Record<string, unknown>;
      this.logger.log(
        `cash delete resolved | requestedCashMovementId=${id} organizationId=${this.context.organizationId()} sourceType=${String(movement.category ?? 'UNKNOWN')} sourceId=${movement.payment_id ?? movement.invoice_id ?? movement.maintenance_expense_id ?? movement.stock_purchase_payment_id ?? movement.stock_purchase_id ?? null}`,
      );
      const workflow = await this.resolveCashMovementTrashWorkflow(client, id, movement, {
        supportsShareholderTrash,
        supportsCashExpenseCategories,
      });
      switch (workflow.type) {
        case 'PAYMENT':
          if (!workflow.sourceId) {
            this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
          }
          return this.trashPaymentInTransaction(client, workflow.sourceId, deletionReason, {
            auditAction: 'CASH_PAYMENT_MOVED_TO_TRASH',
            auditResource: 'cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        case 'SHAREHOLDER_PAYOUT':
          if (!workflow.sourceId) {
            this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
          }
          return this.trashShareholderPayoutInTransaction(client, workflow.sourceId, deletionReason, {
            auditAction: 'SHAREHOLDER_PAYOUT_MOVED_TO_TRASH_FROM_CASH',
            auditResource: 'cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        case 'MAINTENANCE_EXPENSE':
        case 'EXPENSE':
          if (!workflow.sourceId) {
            this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
          }
          return this.trashExpenseInTransaction(client, workflow.sourceId, deletionReason, {
            auditAction: workflow.type === 'EXPENSE'
              ? 'CASH_EXPENSE_MOVED_TO_TRASH_FROM_CASH'
              : 'MAINTENANCE_EXPENSE_MOVED_TO_TRASH_FROM_CASH',
            auditResource: workflow.type === 'EXPENSE' ? 'cash' : 'cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        case 'STOCK_PURCHASE':
          if (!workflow.sourceId) {
            this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
          }
          return this.trashPurchasePaymentInTransaction(client, workflow.sourceId, deletionReason, {
            auditAction: 'STOCK_PURCHASE_PAYMENT_MOVED_TO_TRASH_FROM_CASH',
            auditResource: 'cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        case 'TENANT_CREDIT':
          if (!workflow.sourceId) {
            this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
          }
          return this.trashTenantCreditInTransaction(client, workflow.sourceId, deletionReason, {
            auditAction: 'TENANT_CREDIT_MOVED_TO_TRASH_FROM_CASH',
            auditResource: 'cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        case 'TENANT_CREDIT_REFUND':
          if (!workflow.sourceId) {
            this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
          }
          return this.trashTenantCreditRefundInTransaction(client, workflow.sourceId, deletionReason, {
            auditAction: 'TENANT_CREDIT_REFUND_MOVED_TO_TRASH_FROM_CASH',
            auditResource: 'cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        case 'GUARANTEE_REFUND':
          if (!workflow.sourceId) {
            this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
          }
          return this.trashGuaranteeRefundInTransaction(client, workflow.sourceId, deletionReason, {
            auditAction: 'GUARANTEE_REFUND_MOVED_TO_TRASH_FROM_CASH',
            auditResource: 'cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        default:
          this.throwCashMovementWorkflowNotImplemented(id, movement, workflow.type, workflow.sourceId);
      }
    });
  }

  private async resolveCashMovementEditPolicy(movement: Record<string, unknown>) {
    const sessionStatus = String(movement.session_status ?? '').toUpperCase();
    if (sessionStatus && sessionStatus !== 'OPEN') {
      return {
        editable: false,
        reason: 'La session de caisse est clôturée. Utilisez une écriture de correction ou une contrepassation traçable.',
        sourceType: null,
        sourceId: null,
        sourceRoute: null,
        sourceLabel: null,
      };
    }

    if (Boolean(movement.is_locked)) {
      return {
        editable: false,
        reason: String(movement.locked_reason ?? 'Ce mouvement est verrouillé ou rapproché et ne peut pas être modifié directement.'),
        sourceType: null,
        sourceId: null,
        sourceRoute: null,
        sourceLabel: null,
      };
    }

    const category = String(movement.category ?? '').trim().toUpperCase();
    const paymentId = Number(movement.payment_id ?? 0) || null;
    const invoiceId = Number(movement.invoice_id ?? 0) || null;
    const tenantCreditId = Number(movement.tenant_credit_id ?? 0) || null;
    const stockPurchasePaymentId = Number(movement.stock_purchase_payment_id ?? 0) || null;
    const maintenanceExpenseId = Number(movement.maintenance_expense_id ?? 0) || null;
    const treasuryTransferId = Number(movement.treasury_transfer_id ?? 0) || null;
    const shareholderPayoutLineId = Number(movement.shareholder_payout_line_id ?? 0) || null;
    const salesReservationPaymentId = Number(movement.sales_reservation_payment_id ?? 0) || null;
    const salesReservationRefundId = Number(movement.sales_reservation_refund_id ?? 0) || null;

    if (tenantCreditId || category === 'TENANT_CREDIT') {
      return {
        editable: false,
        reason: 'Ce mouvement provient d’un crédit locataire. Corrigez l’opération source pour préserver la cohérence comptable.',
        sourceType: 'TENANT_CREDIT',
        sourceId: tenantCreditId,
        sourceRoute: tenantCreditId ? `/tenant-credits?credit_id=${tenantCreditId}` : null,
        sourceLabel: 'Corriger le crédit locataire',
      };
    }

    if (category === 'TENANT_CREDIT_REFUND') {
      return {
        editable: false,
        reason: 'Ce mouvement provient d’un remboursement de crédit locataire. La modification directe est interdite.',
        sourceType: 'TENANT_CREDIT_REFUND',
        sourceId: paymentId,
        sourceRoute: paymentId ? `/payments/${paymentId}` : null,
        sourceLabel: 'Ouvrir le reçu lié',
      };
    }

    if (paymentId || invoiceId || ['INVOICE_PAYMENT', 'PAYMENT_REFUND', 'LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND'].includes(category)) {
      return {
        editable: false,
        reason: 'Ce mouvement est généré par un paiement ou une garantie. Corrigez l’opération source au lieu de modifier la caisse directement.',
        sourceType: 'PAYMENT',
        sourceId: paymentId ?? invoiceId,
        sourceRoute: paymentId ? `/payments/${paymentId}` : null,
        sourceLabel: paymentId ? 'Corriger le paiement source' : null,
      };
    }

    if (
      salesReservationPaymentId ||
      salesReservationRefundId ||
      ['SALES_RESERVATION_FEE', 'SALES_RESERVATION_FEE_REFUND', 'SALES_RESERVATION_FEE_REVERSAL'].includes(category)
    ) {
      return {
        editable: false,
        reason: 'Ce mouvement est généré par un encaissement ou un remboursement de frais de réservation. Corrigez l’opération source dans le module Ventes.',
        sourceType: salesReservationRefundId ? 'SALES_RESERVATION_REFUND' : 'SALES_RESERVATION_PAYMENT',
        sourceId: salesReservationRefundId ?? salesReservationPaymentId,
        sourceRoute: null,
        sourceLabel: null,
      };
    }

    if (treasuryTransferId || category === 'BANK_DEPOSIT' || category === 'BANK_WITHDRAWAL') {
      return {
        editable: false,
        reason: 'Ce mouvement provient d’un transfert de trésorerie. Utilisez la fiche du transfert source.',
        sourceType: 'TREASURY_TRANSFER',
        sourceId: treasuryTransferId,
        sourceRoute: treasuryTransferId ? `/treasury-transfers/${treasuryTransferId}` : null,
        sourceLabel: 'Corriger le transfert source',
      };
    }

    if (shareholderPayoutLineId || category === 'SHAREHOLDER_PAYOUT') {
      return {
        editable: false,
        reason: 'Ce mouvement est issu d’un remboursement actionnaire. La modification directe est interdite.',
        sourceType: 'SHAREHOLDER_PAYOUT',
        sourceId: shareholderPayoutLineId,
        sourceRoute: shareholderPayoutLineId ? `/shareholder-payout-lines/${shareholderPayoutLineId}/receipt` : null,
        sourceLabel: shareholderPayoutLineId ? 'Ouvrir le justificatif source' : null,
      };
    }

    if (stockPurchasePaymentId || category === 'STOCK_PURCHASE') {
      return {
        editable: false,
        reason: 'Ce mouvement est généré par un règlement fournisseur. Utilisez le flux source pour corriger l’écriture.',
        sourceType: 'STOCK_PURCHASE',
        sourceId: stockPurchasePaymentId,
        sourceRoute: null,
        sourceLabel: null,
      };
    }

    if (maintenanceExpenseId || category === 'MAINTENANCE_EXPENSE') {
      return {
        editable: false,
        reason: 'Ce mouvement provient d’une dépense de maintenance. Corrigez la dépense source.',
        sourceType: 'MAINTENANCE_EXPENSE',
        sourceId: maintenanceExpenseId,
        sourceRoute: null,
        sourceLabel: null,
      };
    }

    return {
      editable: true,
      reason: null,
      sourceType: null,
      sourceId: null,
      sourceRoute: null,
      sourceLabel: null,
    };
  }

  private async resolveCashMovementTrashWorkflow(
    client: PoolClient,
    cashMovementId: number,
    movement: Record<string, unknown>,
    options: {
      supportsShareholderTrash: boolean;
      supportsMaintenanceExpenseId?: boolean;
      supportsStockPurchasePaymentId?: boolean;
      supportsCashExpenseCategories?: boolean;
    },
  ): Promise<{ type: string; sourceId: number | null }> {
    const rawCategory = String(movement.category ?? '');
    const normalizedCategory = rawCategory.trim().toUpperCase();
    const expenseCategoryLookup = movement.type === 'OUT'
      ? await this.findCashExpenseCategoryForTrash(rawCategory)
      : null;
    const matchedCashExpenseCategory = expenseCategoryLookup?.matchedCategory ?? null;
    const cashExpenseCategoryExists = Boolean(
      matchedCashExpenseCategory && Boolean(matchedCashExpenseCategory.is_active),
    );
    let resolvedWorkflowType = normalizedCategory || 'AUTRE';
    let resolvedSourceId: number | null = null;

    const logCashTrashResolution = () => {
      this.logger.log(
        `cash trash resolution | cashMovementId=${cashMovementId} organizationId=${this.context.organizationId()} movementType=${String(movement.type ?? 'UNKNOWN')} rawCategory=${rawCategory} normalizedCategory=${normalizedCategory} expenseCategoryExists=${cashExpenseCategoryExists} matchedCategoryId=${matchedCashExpenseCategory?.id ?? null} matchedCategoryCode=${matchedCashExpenseCategory?.code ?? null} matchedCategoryActive=${Boolean(matchedCashExpenseCategory?.is_active)} workflowType=${resolvedWorkflowType} sourceId=${resolvedSourceId ?? null}`,
      );
    };

    if (normalizedCategory === 'SHAREHOLDER_PAYOUT') {
      if (!options.supportsShareholderTrash) {
        logCashTrashResolution();
        return { type: 'SHAREHOLDER_PAYOUT', sourceId: null };
      }
      // Preferred resolution:
      // cash_movements.shareholder_payout_line_id
      // Fallback:
      // shareholder_payout_lines.cash_movement_id
      // for backward compatibility.
      const preferredPayoutLineId = Number(movement.shareholder_payout_line_id ?? 0) || null;
      const payoutLineResult = preferredPayoutLineId
        ? await client.query(
            `SELECT id
             FROM shareholder_payout_lines
             WHERE id = $1
               AND organization_id = $2
               AND deleted_at IS NULL
             LIMIT 1
             FOR UPDATE`,
            [preferredPayoutLineId, this.context.organizationId()],
          )
        : await client.query(
            `SELECT id
             FROM shareholder_payout_lines
             WHERE organization_id = $1
               AND cash_movement_id = $2
               AND deleted_at IS NULL
             LIMIT 1
             FOR UPDATE`,
            [this.context.organizationId(), cashMovementId],
          );
      this.logger.log(
        `cash delete shareholder lookup | requestedCashMovementId=${cashMovementId} organizationId=${this.context.organizationId()} payoutLineFound=${Boolean(payoutLineResult.rows[0])} payoutLineId=${payoutLineResult.rows[0]?.id ?? null}`,
      );
      resolvedWorkflowType = 'SHAREHOLDER_PAYOUT';
      resolvedSourceId = payoutLineResult.rows[0] ? Number(payoutLineResult.rows[0].id) : null;
      logCashTrashResolution();
      return {
        type: resolvedWorkflowType,
        sourceId: resolvedSourceId,
      };
    }

    if (normalizedCategory === 'MAINTENANCE_EXPENSE') {
      const directExpenseId = Number(movement.maintenance_expense_id ?? 0) || null;
      if (directExpenseId) {
        resolvedWorkflowType = 'MAINTENANCE_EXPENSE';
        resolvedSourceId = directExpenseId;
        logCashTrashResolution();
        return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
      }
      const expenseResult = await client.query(
        `SELECT id
         FROM maintenance_expenses
         WHERE organization_id = $1
           AND cash_movement_id = $2
           AND deleted_at IS NULL
         LIMIT 1
         FOR UPDATE`,
        [this.context.organizationId(), cashMovementId],
      );
      resolvedWorkflowType = 'MAINTENANCE_EXPENSE';
      resolvedSourceId = expenseResult.rows[0] ? Number(expenseResult.rows[0].id) : null;
      logCashTrashResolution();
      return {
        type: resolvedWorkflowType,
        sourceId: resolvedSourceId,
      };
    }

    if (movement.type === 'OUT' && options.supportsCashExpenseCategories && cashExpenseCategoryExists) {
      resolvedWorkflowType = 'EXPENSE';
      resolvedSourceId = cashMovementId;
      logCashTrashResolution();
      return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
    }

    if (normalizedCategory === 'STOCK_PURCHASE') {
      const directPaymentId = Number(movement.stock_purchase_payment_id ?? 0) || null;
      if (directPaymentId) {
        resolvedWorkflowType = 'STOCK_PURCHASE';
        resolvedSourceId = directPaymentId;
        logCashTrashResolution();
        return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
      }
      const paymentResult = await client.query(
        `SELECT id
         FROM stock_purchase_payments
         WHERE organization_id = $1
           AND cash_movement_id = $2
           AND deleted_at IS NULL
         LIMIT 1
         FOR UPDATE`,
        [this.context.organizationId(), cashMovementId],
      );
      resolvedWorkflowType = 'STOCK_PURCHASE';
      resolvedSourceId = paymentResult.rows[0] ? Number(paymentResult.rows[0].id) : null;
      logCashTrashResolution();
      return {
        type: resolvedWorkflowType,
        sourceId: resolvedSourceId,
      };
    }

    if (normalizedCategory === 'TENANT_CREDIT') {
      const directCreditId = Number(movement.tenant_credit_id ?? 0) || null;
      if (directCreditId) {
        resolvedWorkflowType = 'TENANT_CREDIT';
        resolvedSourceId = directCreditId;
        logCashTrashResolution();
        return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
      }
      const paymentId = Number(movement.payment_id ?? 0) || null;
      if (paymentId) {
        const creditResult = await client.query(
          `SELECT id
           FROM tenant_credits
           WHERE organization_id = $1
             AND source_payment_id = $2
             AND deleted_at IS NULL
           LIMIT 1
           FOR UPDATE`,
          [this.context.organizationId(), paymentId],
        );
        resolvedWorkflowType = 'TENANT_CREDIT';
        resolvedSourceId = creditResult.rows[0] ? Number(creditResult.rows[0].id) : null;
        logCashTrashResolution();
        return {
          type: resolvedWorkflowType,
          sourceId: resolvedSourceId,
        };
      }
      resolvedWorkflowType = 'TENANT_CREDIT';
      resolvedSourceId = null;
      logCashTrashResolution();
      return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
    }

    if (normalizedCategory === 'TENANT_CREDIT_REFUND') {
      const refundResult = await client.query(
        `SELECT id
         FROM tenant_credit_refunds
         WHERE organization_id = $1
           AND cash_movement_id = $2
           AND deleted_at IS NULL
         LIMIT 1
         FOR UPDATE`,
        [this.context.organizationId(), cashMovementId],
      );
      resolvedWorkflowType = 'TENANT_CREDIT_REFUND';
      resolvedSourceId = refundResult.rows[0] ? Number(refundResult.rows[0].id) : null;
      logCashTrashResolution();
      return {
        type: resolvedWorkflowType,
        sourceId: resolvedSourceId,
      };
    }

    if (normalizedCategory === 'BANK_DEPOSIT' || normalizedCategory === 'BANK_WITHDRAWAL' || Number(movement.treasury_transfer_id ?? 0) > 0) {
      const transferId = Number(movement.treasury_transfer_id ?? 0) || null;
      if (transferId) {
        resolvedWorkflowType = 'TREASURY_TRANSFER';
        resolvedSourceId = transferId;
        logCashTrashResolution();
        return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
      }
      const transferResult = await client.query(
        `SELECT id
         FROM treasury_transfers
         WHERE organization_id = $1
           AND (source_cash_movement_id = $2 OR destination_cash_movement_id = $2)
         LIMIT 1`,
        [this.context.organizationId(), cashMovementId],
      );
      resolvedWorkflowType = 'TREASURY_TRANSFER';
      resolvedSourceId = transferResult.rows[0] ? Number(transferResult.rows[0].id) : null;
      logCashTrashResolution();
      return {
        type: resolvedWorkflowType,
        sourceId: resolvedSourceId,
      };
    }

    if (['INVOICE_PAYMENT', 'PAYMENT_REFUND', 'LEASE_GUARANTEE'].includes(normalizedCategory) || Number(movement.payment_id ?? 0) > 0) {
      resolvedWorkflowType = 'PAYMENT';
      resolvedSourceId = Number(movement.payment_id ?? 0) || null;
      logCashTrashResolution();
      return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
    }

    if (normalizedCategory === 'LEASE_GUARANTEE_REFUND') {
      const paymentId = Number(movement.payment_id ?? 0) || null;
      if (paymentId) {
        resolvedWorkflowType = 'GUARANTEE_REFUND';
        resolvedSourceId = paymentId;
        logCashTrashResolution();
        return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
      }
      const guaranteeRefundResult = await client.query(
        `SELECT p.id
         FROM guarantee_cash_movements gcm
         JOIN payments p ON p.guarantee_cash_movement_id = gcm.id AND p.organization_id = gcm.organization_id AND p.deleted_at IS NULL
         WHERE gcm.organization_id = $1
           AND gcm.id = $2
           AND gcm.deleted_at IS NULL
         LIMIT 1
         FOR UPDATE`,
        [this.context.organizationId(), cashMovementId],
      );
      resolvedWorkflowType = 'GUARANTEE_REFUND';
      resolvedSourceId = guaranteeRefundResult.rows[0] ? Number(guaranteeRefundResult.rows[0].id) : null;
      logCashTrashResolution();
      return {
        type: resolvedWorkflowType,
        sourceId: resolvedSourceId,
      };
    }

    if (['SALARY_ADVANCE', 'SALARY_PAYMENT'].includes(normalizedCategory)) {
      resolvedWorkflowType = 'PAYROLL';
      resolvedSourceId = null;
      logCashTrashResolution();
      return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
    }

    resolvedWorkflowType = normalizedCategory || 'AUTRE';
    resolvedSourceId = null;
    logCashTrashResolution();
    return { type: resolvedWorkflowType, sourceId: resolvedSourceId };
  }

  async trashExpense(
    expenseId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    return this.db.transaction((client) => this.trashExpenseInTransaction(client, expenseId, reason, options));
  }

  async trashPurchasePayment(
    paymentId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    return this.db.transaction((client) => this.trashPurchasePaymentInTransaction(client, paymentId, reason, options));
  }

  async trashTenantCredit(
    creditId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    return this.db.transaction((client) => this.trashTenantCreditInTransaction(client, creditId, reason, options));
  }

  async trashTenantCreditRefund(
    refundId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    return this.db.transaction((client) => this.trashTenantCreditRefundInTransaction(client, refundId, reason, options));
  }

  async trashGuaranteeRefund(
    paymentId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    return this.db.transaction((client) => this.trashGuaranteeRefundInTransaction(client, paymentId, reason, options));
  }

  async restorePayment(
    paymentId: number,
    reason?: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    if (!this.hasPermission('payments.update')) {
      throw new ForbiddenException('Permission requise pour restaurer un paiement.');
    }
    return this.db.transaction((client) => this.restorePaymentInTransaction(client, paymentId, reason ?? 'Restauration depuis la corbeille', options));
  }

  async restoreTenantCredit(
    creditId: number,
    reason?: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    if (!this.hasPermission('payments.update')) {
      throw new ForbiddenException('Permission requise pour restaurer un crédit locataire.');
    }
    return this.db.transaction((client) => this.restoreTenantCreditInTransaction(client, creditId, reason ?? 'Restauration depuis la corbeille', options));
  }

  async restoreTenantCreditRefund(
    refundId: number,
    reason?: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    if (!this.hasPermission('payments.update')) {
      throw new ForbiddenException('Permission requise pour restaurer un remboursement de crédit locataire.');
    }
    return this.db.transaction((client) => this.restoreTenantCreditRefundInTransaction(client, refundId, reason ?? 'Restauration depuis la corbeille', options));
  }

  private async trashExpenseInTransaction(
    client: PoolClient,
    expenseId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const organizationId = this.context.organizationId();
    const maintenanceExpenseResult = await client.query(
      `SELECT me.id, me.maintenance_request_id, me.amount, me.expense_date, me.category, me.description,
              me.status, me.cash_movement_id, me.supplier, me.payment_method, me.reference,
              me.attachment_file_name, me.attachment_file_url, me.observation, me.deleted_at
       FROM maintenance_expenses me
       WHERE me.id = $1
         AND me.organization_id = $2
       FOR UPDATE`,
      [expenseId, organizationId],
    );
    let expense = maintenanceExpenseResult.rows[0] ? (requireRow(maintenanceExpenseResult.rows[0], 'Maintenance expense') as Record<string, unknown>) : null;
    let cashMovementId = Number(expense?.cash_movement_id ?? 0) || null;
    let maintenanceRequestId = Number(expense?.maintenance_request_id ?? 0) || null;
    let directCashExpense = false;

    if (!expense) {
      const linkedExpenseResult = await client.query(
        `SELECT me.id, me.maintenance_request_id, me.amount, me.expense_date, me.category, me.description,
                me.status, me.cash_movement_id, me.supplier, me.payment_method, me.reference,
                me.attachment_file_name, me.attachment_file_url, me.observation, me.deleted_at
         FROM maintenance_expenses me
         WHERE me.cash_movement_id = $1
           AND me.organization_id = $2
         FOR UPDATE`,
        [expenseId, organizationId],
      );
      if (linkedExpenseResult.rows[0]) {
        expense = requireRow(linkedExpenseResult.rows[0], 'Maintenance expense') as Record<string, unknown>;
        cashMovementId = Number(expense.cash_movement_id ?? 0) || null;
        maintenanceRequestId = Number(expense.maintenance_request_id ?? 0) || null;
      }
    }

    if (!expense) {
      const cashMovementResult = await client.query(
        `SELECT id, category, amount, movement_date, description, reference, supplier,
                attachment_file_name, attachment_file_url, deleted_at
         FROM cash_movements
         WHERE id = $1
           AND organization_id = $2
         FOR UPDATE`,
        [expenseId, organizationId],
      );
      expense = requireRow(cashMovementResult.rows[0], 'Cash movement expense') as Record<string, unknown>;
      if (expense.deleted_at) {
        throw new ConflictException('Ce mouvement est déjà dans la corbeille.');
      }
      cashMovementId = Number(expense.id ?? expenseId) || expenseId;
      directCashExpense = true;
    } else if (expense.deleted_at) {
      throw new ConflictException('Cette dépense est déjà dans la corbeille.');
    }

    if (cashMovementId) {
      await this.softDeleteFinanceRows(client, 'cash_movements', 'id', cashMovementId, reason);
    }

    if (!directCashExpense) {
      await this.softDeleteFinanceRows(client, 'maintenance_expenses', 'id', Number(expense.id ?? expenseId), reason);
    }

    if (maintenanceRequestId) {
      await this.addMaintenanceTimeline(
        client,
        maintenanceRequestId,
        'EXPENSE_TRASH',
        'Dépense mise en corbeille',
        String(reason ?? '').trim() || 'Dépense supprimée depuis la caisse',
      );
    }

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? (directCashExpense ? 'CASH_EXPENSE_MOVED_TO_TRASH' : 'MAINTENANCE_EXPENSE_MOVED_TO_TRASH'),
      options?.auditResource ?? (directCashExpense ? 'cash' : 'maintenance_expenses'),
      options?.auditResourceId ?? String(expenseId),
      {
        reason,
        maintenance_expense_id: directCashExpense ? null : Number(expense.id ?? expenseId),
        maintenance_request_id: maintenanceRequestId,
        cash_movement_id: cashMovementId,
        category: expense.category ?? null,
        amount: Number(expense.amount ?? 0),
        expense_date: expense.expense_date ?? null,
        source_movement_id: options?.sourceMovementId ?? cashMovementId ?? expenseId,
      },
    );

    return {
      deleted: true,
      maintenance_expense_id: directCashExpense ? null : Number(expense.id ?? expenseId),
      maintenance_request_id: maintenanceRequestId,
      cash_movement_id: cashMovementId,
    };
  }

  private async trashPurchasePaymentInTransaction(
    client: PoolClient,
    paymentId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const paymentResult = await client.query(
      `SELECT spp.id, spp.stock_purchase_id, spp.payment_date, spp.amount, spp.payment_method, spp.reference,
              spp.notes, spp.cash_movement_id, spp.deleted_at
       FROM stock_purchase_payments spp
       WHERE spp.id = $1
         AND spp.organization_id = $2
       FOR UPDATE`,
      [paymentId, this.context.organizationId()],
    );
    const payment = requireRow(paymentResult.rows[0], 'Stock purchase payment') as Record<string, unknown>;
    if (payment.deleted_at) {
      throw new ConflictException('Ce paiement d achat est déjà dans la corbeille.');
    }

    const cashMovementId = Number(payment.cash_movement_id ?? 0) || null;
    if (cashMovementId) {
      await this.softDeleteFinanceRows(client, 'cash_movements', 'id', cashMovementId, reason);
    }

    await client.query(
      `UPDATE stock_purchase_payments
       SET deleted_at = NOW()
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [paymentId, this.context.organizationId()],
    );

    const stockPurchaseId = Number(payment.stock_purchase_id ?? 0) || null;
    if (stockPurchaseId) {
      const totals = await client.query(
        `SELECT COALESCE(SUM(amount), 0)::NUMERIC(14,2) AS paid_amount
         FROM stock_purchase_payments
         WHERE stock_purchase_id = $1
           AND organization_id = $2
           AND deleted_at IS NULL`,
        [stockPurchaseId, this.context.organizationId()],
      );
      const paidAmount = Number(totals.rows[0]?.paid_amount ?? 0);
      await client.query(
        `UPDATE stock_purchases
         SET paid_amount = $2,
             updated_at = NOW()
         WHERE id = $1
           AND organization_id = $3`,
        [stockPurchaseId, paidAmount, this.context.organizationId()],
      );
      await this.refreshStockPurchaseStatus(client, stockPurchaseId);
      await this.addStockPurchaseTimeline(
        client,
        stockPurchaseId,
        'PAYMENT_TRASH',
        'Paiement mis en corbeille',
        String(reason ?? '').trim() || 'Paiement supprimé depuis la caisse',
      );
    }

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? 'STOCK_PURCHASE_PAYMENT_MOVED_TO_TRASH',
      options?.auditResource ?? 'stock_purchase_payments',
      options?.auditResourceId ?? String(paymentId),
      {
        reason,
        stock_purchase_payment_id: paymentId,
        stock_purchase_id: stockPurchaseId,
        payment_date: payment.payment_date ?? null,
        amount: Number(payment.amount ?? 0),
        payment_method: payment.payment_method ?? null,
        reference: payment.reference ?? null,
        cash_movement_id: cashMovementId,
        source_movement_id: options?.sourceMovementId ?? cashMovementId,
      },
    );

    return {
      deleted: true,
      stock_purchase_payment_id: paymentId,
      stock_purchase_id: stockPurchaseId,
      cash_movement_id: cashMovementId,
    };
  }

  /** Remet à jour le statut des factures liées aux paiements donnés (après suppression ou restauration). */
  private async refreshInvoicesForPaymentsInTransaction(client: PoolClient, paymentIds: number[]) {
    const ids = Array.from(new Set(paymentIds.filter((id) => Number.isFinite(id) && id > 0)));
    if (!ids.length) return;
    const organizationId = this.context.organizationId();
    const { rows } = await client.query(
      `SELECT DISTINCT invoice_id
       FROM payment_allocations
       WHERE payment_id = ANY($1::int[])
         AND organization_id = $2
         AND invoice_id IS NOT NULL`,
      [ids, organizationId],
    );
    for (const row of rows) {
      await this.refreshInvoiceStatusInTransaction(client, organizationId, Number(row.invoice_id));
    }
  }

  private async trashTenantCreditInTransaction(
    client: PoolClient,
    creditId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const creditResult = await client.query(
      `SELECT id, source_payment_id, tenant_id, lease_id, currency, original_amount, remaining_amount, status,
              payment_date, reference, notes, deleted_at
       FROM tenant_credits
       WHERE id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [creditId, this.context.organizationId()],
    );
    const credit = requireRow(creditResult.rows[0], 'Tenant credit') as Record<string, unknown>;
    if (credit.deleted_at) {
      throw new ConflictException('Ce crédit locataire est déjà dans la corbeille.');
    }

    const touchedPaymentIds: number[] = [];
    const paymentId = Number(credit.source_payment_id ?? 0) || null;
    if (paymentId) {
      touchedPaymentIds.push(paymentId);
      await this.softDeleteFinanceRows(client, 'cash_movements', 'payment_id', paymentId, reason);
      await this.softDeleteFinanceRows(client, 'payment_allocations', 'payment_id', paymentId, reason);
      await this.softDeleteFinanceRows(client, 'payments', 'id', paymentId, reason);
    }

    const refundRows = await client.query(
      `SELECT id, cash_movement_id
       FROM tenant_credit_refunds
       WHERE tenant_credit_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [creditId, this.context.organizationId()],
    );
    for (const refund of refundRows.rows) {
      const cashMovementId = Number(refund.cash_movement_id ?? 0) || null;
      if (cashMovementId) {
        await this.softDeleteFinanceRows(client, 'cash_movements', 'id', cashMovementId, reason);
      }
      await client.query(
        `UPDATE tenant_credit_refunds
         SET deleted_at = NOW(),
             deleted_by = $2,
             deletion_reason = $3
         WHERE id = $1
           AND organization_id = $4
           AND deleted_at IS NULL`,
        [Number(refund.id), this.context.userId() ?? null, reason, this.context.organizationId()],
      );
    }

    const allocationRows = await client.query(
      `SELECT id, payment_id
       FROM tenant_credit_allocations
       WHERE tenant_credit_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [creditId, this.context.organizationId()],
    );
    for (const allocation of allocationRows.rows) {
      const allocationPaymentId = Number(allocation.payment_id ?? 0) || null;
      if (allocationPaymentId) {
        touchedPaymentIds.push(allocationPaymentId);
        await this.softDeleteFinanceRows(client, 'cash_movements', 'payment_id', allocationPaymentId, reason);
        await this.softDeleteFinanceRows(client, 'payment_allocations', 'payment_id', allocationPaymentId, reason);
        await this.softDeleteFinanceRows(client, 'payments', 'id', allocationPaymentId, reason);
      }
      await client.query(
        `UPDATE tenant_credit_allocations
         SET deleted_at = NOW()
         WHERE id = $1
           AND organization_id = $2
           AND deleted_at IS NULL`,
        [Number(allocation.id), this.context.organizationId()],
      );
    }

    await client.query(
      `UPDATE tenant_credits
       SET deleted_at = NOW(),
           deleted_by = $2,
           deletion_reason = $3
       WHERE id = $1
         AND organization_id = $4
         AND deleted_at IS NULL`,
      [creditId, this.context.userId() ?? null, reason, this.context.organizationId()],
    );

    await this.refreshInvoicesForPaymentsInTransaction(client, touchedPaymentIds);

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? 'TENANT_CREDIT_MOVED_TO_TRASH',
      options?.auditResource ?? 'tenant_credits',
      options?.auditResourceId ?? String(creditId),
      {
        reason,
        tenant_credit_id: creditId,
        tenant_id: Number(credit.tenant_id ?? 0) || null,
        lease_id: Number(credit.lease_id ?? 0) || null,
        source_payment_id: paymentId,
        source_movement_id: options?.sourceMovementId ?? paymentId,
      },
    );

    return {
      deleted: true,
      tenant_credit_id: creditId,
      source_payment_id: paymentId,
    };
  }

  private async trashTenantCreditRefundInTransaction(
    client: PoolClient,
    refundId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const refundResult = await client.query(
      `SELECT id, tenant_credit_id, tenant_id, lease_id, amount, currency, refund_date, payment_method,
              reference, reason AS refund_reason, cash_movement_id, receipt_number, status, deleted_at
       FROM tenant_credit_refunds
       WHERE id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [refundId, this.context.organizationId()],
    );
    const refund = requireRow(refundResult.rows[0], 'Tenant credit refund') as Record<string, unknown>;
    if (refund.deleted_at) {
      throw new ConflictException('Ce remboursement de crédit locataire est déjà dans la corbeille.');
    }

    const cashMovementId = Number(refund.cash_movement_id ?? 0) || null;
    if (cashMovementId) {
      await this.softDeleteFinanceRows(client, 'cash_movements', 'id', cashMovementId, reason);
    }

    await client.query(
      `UPDATE tenant_credit_refunds
       SET deleted_at = NOW(),
           deleted_by = $2,
           deletion_reason = $3
       WHERE id = $1
         AND organization_id = $4
         AND deleted_at IS NULL`,
      [refundId, this.context.userId() ?? null, reason, this.context.organizationId()],
    );

    const creditId = Number(refund.tenant_credit_id ?? 0) || null;
    if (creditId) {
      const remaining = await client.query(
        `SELECT
           tc.original_amount,
           tc.remaining_amount,
           COALESCE(SUM(CASE WHEN tcr.deleted_at IS NULL THEN tcr.amount ELSE 0 END), 0)::NUMERIC(14,2) AS active_refunds
         FROM tenant_credits tc
         LEFT JOIN tenant_credit_refunds tcr ON tcr.tenant_credit_id = tc.id AND tcr.organization_id = tc.organization_id
         WHERE tc.id = $1 AND tc.organization_id = $2
         GROUP BY tc.id`,
        [creditId, this.context.organizationId()],
      );
      const originalAmount = Number(remaining.rows[0]?.original_amount ?? 0);
      const activeRefunds = Number(remaining.rows[0]?.active_refunds ?? 0);
      const nextRemaining = Number(Math.max(originalAmount - activeRefunds, 0).toFixed(2));
      const nextStatus = nextRemaining <= 0 ? 'REFUNDED' : nextRemaining < originalAmount ? 'PARTIALLY_USED' : 'AVAILABLE';
      await client.query(
        `UPDATE tenant_credits
         SET remaining_amount = $2,
             status = $3,
             updated_at = NOW()
         WHERE id = $1
           AND organization_id = $4`,
        [creditId, nextRemaining, nextStatus, this.context.organizationId()],
      );
    }

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? 'TENANT_CREDIT_REFUND_MOVED_TO_TRASH',
      options?.auditResource ?? 'tenant_credit_refunds',
      options?.auditResourceId ?? String(refundId),
      {
        reason,
        tenant_credit_refund_id: refundId,
        tenant_credit_id: creditId,
        tenant_id: Number(refund.tenant_id ?? 0) || null,
        lease_id: Number(refund.lease_id ?? 0) || null,
        amount: Number(refund.amount ?? 0),
        currency: refund.currency ?? null,
        cash_movement_id: cashMovementId,
        source_movement_id: options?.sourceMovementId ?? cashMovementId,
      },
    );

    return {
      deleted: true,
      tenant_credit_refund_id: refundId,
      tenant_credit_id: creditId,
      cash_movement_id: cashMovementId,
    };
  }

  private async trashGuaranteeRefundInTransaction(
    client: PoolClient,
    paymentId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const paymentResult = await client.query(
      `SELECT id, payment_type, lease_guarantee_id, deleted_at
       FROM payments
       WHERE id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [paymentId, this.context.organizationId()],
    );
    const payment = requireRow(paymentResult.rows[0], 'Guarantee refund payment') as Record<string, unknown>;
    if (payment.deleted_at) {
      throw new ConflictException('Ce remboursement de garantie est déjà dans la corbeille.');
    }
    if (String(payment.payment_type ?? '').toUpperCase() !== 'GUARANTEE') {
      throw new ConflictException('Ce paiement n est pas un remboursement de garantie.');
    }
    return this.trashPaymentInTransaction(client, paymentId, reason, {
      auditAction: options?.auditAction ?? 'GUARANTEE_REFUND_MOVED_TO_TRASH_FROM_CASH',
      auditResource: options?.auditResource ?? 'cash',
      auditResourceId: options?.auditResourceId ?? String(options?.sourceMovementId ?? paymentId),
      sourceMovementId: options?.sourceMovementId ?? paymentId,
    });
  }

  private async restorePaymentInTransaction(
    client: PoolClient,
    paymentId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const paymentResult = await client.query(
      `SELECT id, payment_type, lease_guarantee_id, invoice_id, deleted_at
       FROM payments
       WHERE id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [paymentId, this.context.organizationId()],
    );
    const payment = requireRow(paymentResult.rows[0], 'Payment') as Record<string, unknown>;
    if (!payment.deleted_at) {
      throw new ConflictException('Ce paiement est déjà actif.');
    }

    const allocationRows = await client.query(
      `SELECT id, invoice_id
       FROM payment_allocations
       WHERE payment_id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [paymentId, this.context.organizationId()],
    );
    const invoiceIds = Array.from(
      new Set(
        [
          Number(payment.invoice_id ?? 0),
          ...allocationRows.rows.map((row) => Number(row.invoice_id ?? 0)),
        ].filter((invoiceId) => invoiceId > 0),
      ),
    );

    await this.restoreFinanceRows(client, 'cash_movements', 'payment_id', paymentId);
    await this.restoreFinanceRows(client, 'guarantee_cash_movements', 'payment_id', paymentId);
    if (await this.tableExists('syndic_cash_movements')) {
      await this.restoreFinanceRows(client, 'syndic_cash_movements', 'payment_id', paymentId);
    }
    await this.restoreFinanceRows(client, 'payment_allocations', 'payment_id', paymentId);
    await this.restoreFinanceRows(client, 'payments', 'id', paymentId);

    for (const invoiceId of invoiceIds) {
      await this.refreshInvoiceStatusInTransaction(client, this.context.organizationId(), invoiceId);
    }

    if (String(payment.payment_type ?? '').toUpperCase() === 'GUARANTEE' && Number(payment.lease_guarantee_id ?? 0) > 0) {
      await this.recalculateLeaseGuaranteeFromActiveRows(client, Number(payment.lease_guarantee_id));
    }

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? 'PAYMENT_RESTORED',
      options?.auditResource ?? 'payments',
      options?.auditResourceId ?? String(paymentId),
      {
        reason,
        payment_id: paymentId,
        payment_type: payment.payment_type ?? 'INVOICE',
        invoice_ids: invoiceIds,
        lease_guarantee_id: Number(payment.lease_guarantee_id ?? 0) || null,
        source_movement_id: options?.sourceMovementId ?? null,
        restored: true,
      },
    );

    return {
      restored: true,
      payment_id: paymentId,
      payment_type: String(payment.payment_type ?? 'INVOICE'),
      invoice_ids: invoiceIds,
      lease_guarantee_id: Number(payment.lease_guarantee_id ?? 0) || null,
    };
  }

  private async restoreTenantCreditInTransaction(
    client: PoolClient,
    creditId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const creditResult = await client.query(
      `SELECT id, source_payment_id, tenant_id, lease_id, currency, original_amount, remaining_amount, status,
              payment_date, reference, notes, deleted_at
       FROM tenant_credits
       WHERE id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [creditId, this.context.organizationId()],
    );
    const credit = requireRow(creditResult.rows[0], 'Tenant credit') as Record<string, unknown>;
    if (!credit.deleted_at) {
      throw new ConflictException('Ce crédit locataire est déjà actif.');
    }

    const deletedRefunds = await client.query(
      `SELECT id, cash_movement_id
       FROM tenant_credit_refunds
       WHERE tenant_credit_id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [creditId, this.context.organizationId()],
    );
    const deletedAllocations = await client.query(
      `SELECT id, payment_id
       FROM tenant_credit_allocations
       WHERE tenant_credit_id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [creditId, this.context.organizationId()],
    );

    const sourcePaymentId = Number(credit.source_payment_id ?? 0) || null;

    for (const refund of deletedRefunds.rows) {
      const cashMovementId = Number(refund.cash_movement_id ?? 0) || null;
      if (cashMovementId) {
        await this.restoreFinanceRows(client, 'cash_movements', 'id', cashMovementId);
      }
      await this.restoreFinanceRows(client, 'tenant_credit_refunds', 'id', Number(refund.id));
    }

    const restoredPaymentIds: number[] = [];
    for (const allocation of deletedAllocations.rows) {
      const allocationPaymentId = Number(allocation.payment_id ?? 0) || null;
      if (allocationPaymentId) {
        restoredPaymentIds.push(allocationPaymentId);
        await this.restoreFinanceRows(client, 'cash_movements', 'payment_id', allocationPaymentId);
        await this.restoreFinanceRows(client, 'payment_allocations', 'payment_id', allocationPaymentId);
        await this.restoreFinanceRows(client, 'payments', 'id', allocationPaymentId);
      }
      await this.restoreFinanceRows(client, 'tenant_credit_allocations', 'id', Number(allocation.id));
    }

    if (sourcePaymentId) {
      await this.restoreFinanceRows(client, 'cash_movements', 'payment_id', sourcePaymentId);
      await this.restoreFinanceRows(client, 'payment_allocations', 'payment_id', sourcePaymentId);
      await this.restoreFinanceRows(client, 'payments', 'id', sourcePaymentId);
    }

    await this.restoreFinanceRows(client, 'tenant_credits', 'id', creditId);
    if (sourcePaymentId) restoredPaymentIds.push(sourcePaymentId);
    await this.refreshInvoicesForPaymentsInTransaction(client, restoredPaymentIds);

    const balanceRows = await client.query(
      `SELECT tc.original_amount,
              COALESCE(SUM(CASE WHEN tca.deleted_at IS NULL THEN tca.amount_applied ELSE 0 END), 0)::NUMERIC(14,2) AS active_allocations,
              COALESCE(SUM(CASE WHEN tcr.deleted_at IS NULL THEN tcr.amount ELSE 0 END), 0)::NUMERIC(14,2) AS active_refunds
       FROM tenant_credits tc
       LEFT JOIN tenant_credit_allocations tca ON tca.tenant_credit_id = tc.id AND tca.organization_id = tc.organization_id
       LEFT JOIN tenant_credit_refunds tcr ON tcr.tenant_credit_id = tc.id AND tcr.organization_id = tc.organization_id
       WHERE tc.id = $1 AND tc.organization_id = $2
       GROUP BY tc.id`,
      [creditId, this.context.organizationId()],
    );
    const originalAmount = Number(balanceRows.rows[0]?.original_amount ?? 0);
    const activeAllocations = Number(balanceRows.rows[0]?.active_allocations ?? 0);
    const activeRefunds = Number(balanceRows.rows[0]?.active_refunds ?? 0);
    const remainingAmount = Number(Math.max(originalAmount - activeAllocations - activeRefunds, 0).toFixed(2));
    const nextStatus = activeAllocations > 0
      ? (remainingAmount <= 0 ? 'USED' : 'PARTIALLY_USED')
      : activeRefunds > 0
        ? (remainingAmount <= 0 ? 'REFUNDED' : 'PARTIALLY_USED')
        : 'AVAILABLE';
    await client.query(
      `UPDATE tenant_credits
       SET remaining_amount = $2,
           status = $3,
           deleted_at = NULL,
           deleted_by = NULL,
           deletion_reason = NULL,
           updated_at = NOW()
       WHERE id = $1
         AND organization_id = $4`,
      [creditId, remainingAmount, nextStatus, this.context.organizationId()],
    );

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? 'TENANT_CREDIT_RESTORED',
      options?.auditResource ?? 'tenant_credits',
      options?.auditResourceId ?? String(creditId),
      {
        reason,
        tenant_credit_id: creditId,
        source_payment_id: sourcePaymentId,
        source_movement_id: options?.sourceMovementId ?? sourcePaymentId,
        restored: true,
        remaining_amount: remainingAmount,
        status: nextStatus,
      },
    );

    return {
      restored: true,
      tenant_credit_id: creditId,
      source_payment_id: sourcePaymentId,
      remaining_amount: remainingAmount,
      status: nextStatus,
    };
  }

  private async restoreTenantCreditRefundInTransaction(
    client: PoolClient,
    refundId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const refundResult = await client.query(
      `SELECT id, tenant_credit_id, cash_movement_id, deleted_at
       FROM tenant_credit_refunds
       WHERE id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [refundId, this.context.organizationId()],
    );
    const refund = requireRow(refundResult.rows[0], 'Tenant credit refund') as Record<string, unknown>;
    if (!refund.deleted_at) {
      throw new ConflictException('Ce remboursement de crédit locataire est déjà actif.');
    }

    const cashMovementId = Number(refund.cash_movement_id ?? 0) || null;
    if (cashMovementId) {
      await this.restoreFinanceRows(client, 'cash_movements', 'id', cashMovementId);
    }
    await this.restoreFinanceRows(client, 'tenant_credit_refunds', 'id', refundId);

    const creditId = Number(refund.tenant_credit_id ?? 0) || null;
    if (creditId) {
      const balanceRows = await client.query(
        `SELECT tc.original_amount,
                COALESCE(SUM(CASE WHEN tca.deleted_at IS NULL THEN tca.amount_applied ELSE 0 END), 0)::NUMERIC(14,2) AS active_allocations,
                COALESCE(SUM(CASE WHEN tcr.deleted_at IS NULL THEN tcr.amount ELSE 0 END), 0)::NUMERIC(14,2) AS active_refunds
         FROM tenant_credits tc
         LEFT JOIN tenant_credit_allocations tca ON tca.tenant_credit_id = tc.id AND tca.organization_id = tc.organization_id
         LEFT JOIN tenant_credit_refunds tcr ON tcr.tenant_credit_id = tc.id AND tcr.organization_id = tc.organization_id
         WHERE tc.id = $1 AND tc.organization_id = $2
         GROUP BY tc.id`,
        [creditId, this.context.organizationId()],
      );
      const originalAmount = Number(balanceRows.rows[0]?.original_amount ?? 0);
      const activeAllocations = Number(balanceRows.rows[0]?.active_allocations ?? 0);
      const activeRefunds = Number(balanceRows.rows[0]?.active_refunds ?? 0);
      const remainingAmount = Number(Math.max(originalAmount - activeAllocations - activeRefunds, 0).toFixed(2));
      const nextStatus = activeAllocations > 0
        ? (remainingAmount <= 0 ? 'USED' : 'PARTIALLY_USED')
        : activeRefunds > 0
          ? (remainingAmount <= 0 ? 'REFUNDED' : 'PARTIALLY_USED')
          : 'AVAILABLE';
      await client.query(
        `UPDATE tenant_credits
         SET remaining_amount = $2,
             status = $3,
             updated_at = NOW()
         WHERE id = $1
           AND organization_id = $4`,
        [creditId, remainingAmount, nextStatus, this.context.organizationId()],
      );
    }

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? 'TENANT_CREDIT_REFUND_RESTORED',
      options?.auditResource ?? 'tenant_credit_refunds',
      options?.auditResourceId ?? String(refundId),
      {
        reason,
        tenant_credit_refund_id: refundId,
        tenant_credit_id: creditId,
        cash_movement_id: cashMovementId,
        source_movement_id: options?.sourceMovementId ?? cashMovementId,
        restored: true,
      },
    );

    return {
      restored: true,
      tenant_credit_refund_id: refundId,
      tenant_credit_id: creditId,
      cash_movement_id: cashMovementId,
    };
  }

  private async restoreFinanceRows(
    client: PoolClient,
    tableName: 'payments' | 'payment_allocations' | 'cash_movements' | 'guarantee_cash_movements' | 'syndic_cash_movements' | 'tenant_credits' | 'tenant_credit_refunds' | 'tenant_credit_allocations',
    keyColumn: 'id' | 'payment_id',
    value: number,
  ) {
    const supportsDeletionReason = await this.columnExists(tableName, 'deletion_reason');
    const supportsDeletedBy = await this.columnExists(tableName, 'deleted_by');
    const supportsRestoredAt = await this.columnExists(tableName, 'restored_at');
    const supportsRestoredBy = await this.columnExists(tableName, 'restored_by');
    const assignments = ['deleted_at = NULL'];
    const params: unknown[] = [value, this.context.organizationId()];
    let index = 3;
    if (supportsDeletionReason) {
      assignments.push(`deletion_reason = NULL`);
    }
    if (supportsDeletedBy) {
      assignments.push(`deleted_by = NULL`);
    }
    if (supportsRestoredAt) {
      assignments.push(`restored_at = NOW()`);
    }
    if (supportsRestoredBy) {
      assignments.push(`restored_by = $${index}`);
      params.push(this.context.userId() ?? null);
      index += 1;
    }
    await client.query(
      `UPDATE ${tableName}
       SET ${assignments.join(', ')}
       WHERE ${keyColumn} = $1
         AND organization_id = $2`,
      params,
    );
  }

  private throwCashMovementWorkflowNotImplemented(
    cashMovementId: number,
    movement: Record<string, unknown>,
    workflowType: string,
    sourceId: number | null,
  ): never {
    this.logger.warn(
      `cash delete workflow not implemented | requestedCashMovementId=${cashMovementId} organizationId=${this.context.organizationId()} category=${String(movement.category ?? 'UNKNOWN')} workflowType=${workflowType} sourceId=${sourceId ?? null}`,
    );
    throw new ConflictException("Le workflow de suppression de ce type de mouvement n'est pas encore implémenté.");
  }

  async trashPayment(
    paymentId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    return this.db.transaction((client) =>
      this.trashPaymentInTransaction(client, paymentId, reason, options),
    );
  }

  async trashShareholderPayout(
    payoutLineId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    await this.ensureShareholderSchema();
    if (!this.hasPermission('shareholder_payouts.delete')) {
      throw new ForbiddenException('Permission requise pour supprimer un remboursement actionnaire.');
    }
    const deletionReason = String(reason ?? '').trim();
    if (!deletionReason) {
      throw new BadRequestException('Le motif de suppression est obligatoire.');
    }
    this.logger.log(
      `shareholder payout trash transaction start | payoutLineId=${payoutLineId} organizationId=${this.context.organizationId()} sourceMovementId=${options?.sourceMovementId ?? null}`,
    );
    try {
      const result = await this.db.transaction((client) =>
        this.trashShareholderPayoutInTransaction(client, payoutLineId, deletionReason, options),
      );
      this.logger.log(
        `shareholder payout trash transaction commit OK | payoutLineId=${payoutLineId} organizationId=${this.context.organizationId()} sourceMovementId=${options?.sourceMovementId ?? null}`,
      );
      return result;
    } catch (error) {
      this.logShareholderPayoutTrashError('transaction', payoutLineId, error);
      throw error;
    }
  }

  async stockCategories() {
    return this.findAll('stock_categories', 'name');
  }

  async createStockCategory(body: Record<string, unknown>) {
    return this.insert('stock_categories', { status: 'ACTIVE', ...body }, ['name', 'description', 'status']);
  }

  async stockItems() {
    const { rows } = await this.db.query(`
      SELECT si.*,
             last_entry.movement_date AS last_entry_date,
             last_exit.movement_date AS last_exit_date,
             CASE
               WHEN si.status <> 'ACTIVE' THEN 'INACTIVE'
               WHEN si.current_quantity <= 0 THEN 'OUT_OF_STOCK'
               WHEN si.current_quantity <= si.minimum_quantity THEN 'LOW_STOCK'
               ELSE 'OK'
             END AS stock_alert
      FROM stock_items si
      LEFT JOIN LATERAL (
        SELECT movement_date FROM stock_movements
        WHERE stock_item_id = si.id AND organization_id = si.organization_id
          AND deleted_at IS NULL AND type IN ('IN', 'ENTRY', 'RETURN', 'INVENTORY_GAIN')
        ORDER BY movement_date DESC, id DESC LIMIT 1
      ) last_entry ON TRUE
      LEFT JOIN LATERAL (
        SELECT movement_date FROM stock_movements
        WHERE stock_item_id = si.id AND organization_id = si.organization_id
          AND deleted_at IS NULL AND type IN ('OUT', 'EXIT', 'MAINTENANCE_CONSUMPTION', 'INVENTORY_LOSS')
        ORDER BY movement_date DESC, id DESC LIMIT 1
      ) last_exit ON TRUE
      WHERE si.organization_id = $1 AND si.deleted_at IS NULL
      ORDER BY si.name
    `, [this.context.organizationId()]);
    return rows;
  }

  async stockItemDetail(id: number) {
    const item = await this.db.query(
      `SELECT * FROM stock_items WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const movements = await this.db.query(
      `SELECT sm.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM stock_movements sm
       LEFT JOIN app_users u ON u.id = sm.created_by
       WHERE sm.stock_item_id = $1 AND sm.organization_id = $2 AND sm.deleted_at IS NULL
       ORDER BY sm.movement_date DESC, sm.id DESC`,
      [id, this.context.organizationId()],
    );
    const [inventories, alerts] = await Promise.all([
      this.db.query(
        `SELECT ic.inventory_number, ic.count_date, ic.status, icl.theoretical_quantity,
                icl.physical_quantity, icl.difference_quantity, icl.difference_cost
         FROM inventory_count_lines icl
         JOIN inventory_counts ic ON ic.id = icl.inventory_count_id
         WHERE icl.stock_item_id = $1 AND icl.organization_id = $2
           AND icl.deleted_at IS NULL AND ic.deleted_at IS NULL
         ORDER BY ic.count_date DESC, ic.id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT * FROM stock_alerts
         WHERE stock_item_id = $1 AND organization_id = $2 AND deleted_at IS NULL
         ORDER BY created_at DESC`,
        [id, this.context.organizationId()],
      ),
    ]);
    return { ...requireRow(item.rows[0], 'Stock item'), movements: movements.rows, inventories: inventories.rows, alerts: alerts.rows };
  }

  async employeeContracts() {
    const { rows } = await this.db.query(
      `SELECT ec.*,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS employee_name
       FROM employee_contracts ec
       JOIN employees e ON e.id = ec.employee_id
       WHERE ec.organization_id = $1 AND ec.deleted_at IS NULL
       ORDER BY ec.start_date DESC, ec.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async createEmployeeContract(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const contractNumber = body.contract_number ? String(body.contract_number) : await this.nextEmployeeContractNumber(client);
      const salaryAmount = Number(body.salary_amount ?? body.monthly_salary ?? 0);
      const row = await this.insertInTransaction(client, 'employee_contracts', {
        ...body,
        contract_number: contractNumber,
        salary_amount: salaryAmount,
        currency: body.currency ?? 'USD',
        status: body.status ?? 'ACTIVE',
      }, [
        'employee_id', 'contract_number', 'contract_type', 'start_date', 'end_date', 'salary_amount', 'currency',
        'job_title', 'department', 'contract_file_name', 'contract_file_url', 'observations', 'status', 'created_by',
      ]);
      await client.query(
        `UPDATE employees
         SET contract_type = COALESCE($2, contract_type),
             monthly_salary = COALESCE(NULLIF($3::NUMERIC, 0), monthly_salary),
             job_title = COALESCE($4, job_title),
             department = COALESCE($5, department),
             signed_contract_attachment_name = COALESCE($6, signed_contract_attachment_name),
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $7 AND deleted_at IS NULL`,
        [
          row.employee_id,
          row.contract_type ?? null,
          salaryAmount,
          row.job_title ?? null,
          row.department ?? null,
          row.contract_file_name ?? null,
          this.context.organizationId(),
        ],
      );
      return row;
    });
  }

  async employeeAttendance(filters: { month?: number; year?: number; department?: string; employeeId?: number } = {}) {
    const { rows } = await this.db.query(
      `SELECT ema.*,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS employee_name,
              e.department,
              e.job_title,
              e.employee_number,
              (e.monthly_salary + e.transport_allowance + e.other_expenses)::NUMERIC(12,2) AS monthly_salary
       FROM employee_monthly_attendance ema
       JOIN employees e ON e.id = ema.employee_id
       WHERE ema.organization_id = $1 AND ema.deleted_at IS NULL
         AND ($2::INT IS NULL OR ema.month = $2)
         AND ($3::INT IS NULL OR ema.year = $3)
         AND ($4::TEXT IS NULL OR e.department = $4)
         AND ($5::INT IS NULL OR ema.employee_id = $5)
       ORDER BY ema.year DESC, ema.month DESC, e.last_name, e.first_name`,
      [this.context.organizationId(), filters.month ?? null, filters.year ?? null, filters.department ?? null, filters.employeeId ?? null],
    );
    return rows;
  }

  async employeeAttendanceTemplate(month?: number, year?: number, department?: string) {
    const normalizedMonth = this.normalizeMonth(month);
    const normalizedYear = this.normalizeYear(year);
    const { rows } = await this.db.query(
      `SELECT e.id AS employee_id,
              e.employee_number,
              CONCAT(e.first_name, ' ', COALESCE(e.post_name || ' ', ''), e.last_name) AS employee_name,
              e.department,
              e.job_title,
              e.monthly_salary,
              e.transport_allowance,
              e.other_expenses,
              COALESCE(ema.id, 0) AS attendance_id,
              ema.status,
              ema.working_days,
              ema.present_days,
              ema.paid_leave_days,
              ema.sick_days,
              ema.unjustified_absence_days,
              ema.late_count,
              ema.overtime_hours,
              ema.absence_deduction,
              ema.estimated_net_salary,
              ema.observations,
              COALESCE(adv.total, 0)::NUMERIC(12,2) AS advances_total
       FROM employees e
       LEFT JOIN employee_monthly_attendance ema
         ON ema.employee_id = e.id
        AND ema.organization_id = e.organization_id
        AND ema.deleted_at IS NULL
        AND ema.month = $2
        AND ema.year = $3
       LEFT JOIN (
         SELECT employee_id, COALESCE(SUM(amount), 0)::NUMERIC(12,2) AS total
         FROM salary_advances
         WHERE organization_id = $1
           AND deleted_at IS NULL
           AND status = 'PAID'
           AND EXTRACT(MONTH FROM advance_date) = $2
           AND EXTRACT(YEAR FROM advance_date) = $3
         GROUP BY employee_id
       ) adv ON adv.employee_id = e.id
       WHERE e.organization_id = $1
         AND e.deleted_at IS NULL
         AND e.status = 'ACTIVE'
         AND ($4::TEXT IS NULL OR e.department = $4)
       ORDER BY e.last_name, e.first_name`,
      [this.context.organizationId(), normalizedMonth, normalizedYear, department ?? null],
    );
    return rows.map((row) => {
      const workingDays = Number(row.working_days ?? 0);
      const paidLeaveDays = Number(row.paid_leave_days ?? 0);
      const sickDays = Number(row.sick_days ?? 0);
      const unjustifiedAbsenceDays = Number(row.unjustified_absence_days ?? 0);
      const effectiveWorkingDays = workingDays > 0 ? workingDays : 26;
      const presentDays = row.present_days !== null && row.present_days !== undefined
        ? Number(row.present_days)
        : Math.max(effectiveWorkingDays - paidLeaveDays - sickDays - unjustifiedAbsenceDays, 0);
      const metrics = this.calculateMonthlyAttendanceMetrics(
        this.employeeCompensationTotal(row),
        effectiveWorkingDays,
        unjustifiedAbsenceDays,
        Number(row.advances_total ?? 0),
      );
      return {
        employee_id: row.employee_id,
        employee_number: row.employee_number,
        employee_name: row.employee_name,
        department: row.department,
        job_title: row.job_title,
        monthly_salary: this.employeeCompensationTotal(row),
        month: normalizedMonth,
        year: normalizedYear,
        attendance_id: Number(row.attendance_id || 0) || null,
        working_days: effectiveWorkingDays,
        paid_leave_days: paidLeaveDays,
        sick_days: sickDays,
        unjustified_absence_days: unjustifiedAbsenceDays,
        late_count: Number(row.late_count ?? 0),
        overtime_hours: Number(row.overtime_hours ?? 0),
        present_days: presentDays,
        absence_deduction: row.absence_deduction !== null && row.absence_deduction !== undefined ? Number(row.absence_deduction) : metrics.absenceDeduction,
        estimated_net_salary: row.estimated_net_salary !== null && row.estimated_net_salary !== undefined ? Number(row.estimated_net_salary) : metrics.estimatedNetSalary,
        advances_total: Number(row.advances_total ?? 0),
        status: row.status ?? 'DRAFT',
        observations: row.observations ?? null,
        locked: row.status === 'VALIDATED',
      };
    });
  }

  async createEmployeeAttendance(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => this.upsertEmployeeMonthlyAttendance(client, this.normalizeAttendancePayload(body)));
  }

  async createEmployeeAttendanceBulk(body: Record<string, unknown>) {
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!rows.length) throw new BadRequestException('Aucune ligne de pointage à enregistrer.');
    return this.db.transaction(async (client) => {
      const saved = [];
      for (const row of rows) {
        const payload = this.normalizeAttendancePayload({
          ...row,
          month: row.month ?? body.month,
          year: row.year ?? body.year,
          working_days: row.working_days ?? body.working_days,
          status: row.status ?? body.status ?? 'DRAFT',
        });
        saved.push(await this.upsertEmployeeMonthlyAttendance(client, payload));
      }
      return saved;
    });
  }

  async validateEmployeeAttendance(id: number) {
    const { rows } = await this.db.query(
      `UPDATE employee_monthly_attendance
       SET status = 'VALIDATED', validated_at = NOW(), validated_by = $3, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, this.context.organizationId(), this.context.userId() ?? 1],
    );
    return requireRow(rows[0], 'Employee monthly attendance');
  }

  async validateEmployeeAttendanceMonth(body: Record<string, unknown>) {
    const month = this.normalizeMonth(body.month);
    const year = this.normalizeYear(body.year);
    const department = body.department ? String(body.department) : null;
    const employeeIds = Array.isArray(body.employee_ids) ? body.employee_ids.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0) : [];
    return this.db.transaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE employee_monthly_attendance ema
         SET status = 'VALIDATED', validated_at = NOW(), validated_by = $5, updated_at = NOW()
         FROM employees e
         WHERE ema.employee_id = e.id
           AND ema.organization_id = $1
           AND ema.deleted_at IS NULL
           AND ema.month = $2
           AND ema.year = $3
           AND e.organization_id = $1
           AND e.deleted_at IS NULL
           AND ($4::TEXT IS NULL OR e.department = $4)
           AND (CARDINALITY($6::INT[]) = 0 OR ema.employee_id = ANY($6::INT[]))
           AND ema.status <> 'VALIDATED'
         RETURNING ema.*`,
        [this.context.organizationId(), month, year, department, this.context.userId() ?? 1, employeeIds],
      );
      return rows;
    });
  }

  async hrReport(month?: number, year?: number) {
    const employees = await this.employees();
    const contracts = await this.employeeContracts();
    const advances = await this.salaryAdvances();
    const leaves = await this.leaves();
    const monthFilter = month ?? new Date().getMonth() + 1;
    const yearFilter = year ?? new Date().getFullYear();
    const payrolls = await this.payrolls({ month: monthFilter, year: yearFilter });
    const attendance = await this.employeeAttendance({ month: monthFilter, year: yearFilter });
    const expiringContracts = contracts.filter((row) => row.end_date && new Date(row.end_date).getTime() <= Date.now() + 1000 * 60 * 60 * 24 * 45);
    const monthlyPayroll = payrolls.filter((row) => Number(row.month) === monthFilter && Number(row.year) === yearFilter);
    const monthlyAttendance = attendance.filter((row) => Number(row.month) === monthFilter && Number(row.year) === yearFilter);
    const byDepartmentMap = new Map<string, number>();
    for (const employee of employees) {
      const key = String(employee.department ?? 'Non renseigné');
      byDepartmentMap.set(key, (byDepartmentMap.get(key) ?? 0) + 1);
    }
    return {
      summary: {
        total_employees: employees.length,
        active_employees: employees.filter((row) => row.status === 'ACTIVE').length,
        monthly_payroll: monthlyPayroll.reduce((sum, row) => sum + Number(row.net_salary ?? 0), 0),
        advances_open: advances.filter((row) => row.status !== 'PAID' && row.status !== 'REJECTED').length,
        contracts_expiring: expiringContracts.length,
        absences: monthlyAttendance.reduce((sum, row) => sum + Number(row.unjustified_absence_days ?? 0), 0),
        delays: monthlyAttendance.reduce((sum, row) => sum + Number(row.late_count ?? 0), 0),
      },
      employees,
      contracts,
      advances,
      leaves,
      attendance,
      payrolls,
      by_department: Array.from(byDepartmentMap.entries()).map(([department, count]) => ({ department, count })),
      expiring_contracts: expiringContracts,
      current_month: `${yearFilter}-${String(monthFilter).padStart(2, '0')}`,
    };
  }

  async stockPurchases() {
    const { rows } = await this.db.query(
      `SELECT sp.*,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name,
              COUNT(spl.id)::INT AS line_count
       FROM stock_purchases sp
       LEFT JOIN stock_purchase_lines spl
         ON spl.stock_purchase_id = sp.id AND spl.deleted_at IS NULL
       LEFT JOIN app_users u ON u.id = sp.created_by
       WHERE sp.organization_id = $1 AND sp.deleted_at IS NULL
       GROUP BY sp.id, u.first_name, u.last_name
       ORDER BY sp.purchase_date DESC, sp.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async stockPurchaseDetail(id: number) {
    const purchase = await this.db.query(
      `SELECT sp.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM stock_purchases sp
       LEFT JOIN app_users u ON u.id = sp.created_by
       WHERE sp.id = $1 AND sp.organization_id = $2 AND sp.deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const row = requireRow(purchase.rows[0], 'Stock purchase');
    const [lines, receipts, payments, timeline, stockMovements, cashMovements, attachments] = await Promise.all([
      this.db.query(
        `SELECT spl.*, si.code AS item_code, si.name AS item_name, si.unit, si.category
         FROM stock_purchase_lines spl
         JOIN stock_items si ON si.id = spl.stock_item_id
         WHERE spl.stock_purchase_id = $1 AND spl.organization_id = $2 AND spl.deleted_at IS NULL
         ORDER BY spl.id`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT spr.*,
                (
                  SELECT COALESCE(SUM(quantity_received), 0)
                  FROM stock_purchase_receipt_lines sprl
                  WHERE sprl.stock_purchase_receipt_id = spr.id
                    AND sprl.organization_id = spr.organization_id
                    AND sprl.deleted_at IS NULL
                )::FLOAT AS quantity_received
         FROM stock_purchase_receipts spr
         WHERE spr.stock_purchase_id = $1 AND spr.organization_id = $2 AND spr.deleted_at IS NULL
         ORDER BY spr.receipt_date DESC, spr.id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT spp.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
         FROM stock_purchase_payments spp
         LEFT JOIN app_users u ON u.id = spp.created_by
         WHERE spp.stock_purchase_id = $1 AND spp.organization_id = $2 AND spp.deleted_at IS NULL
         ORDER BY spp.payment_date DESC, spp.id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT spt.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
         FROM stock_purchase_timeline spt
         LEFT JOIN app_users u ON u.id = spt.created_by
         WHERE spt.stock_purchase_id = $1 AND spt.organization_id = $2
         ORDER BY spt.created_at DESC, spt.id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT sm.*, si.code AS item_code, si.name AS item_name, si.unit,
                CONCAT(u.first_name, ' ', u.last_name) AS user_name
         FROM stock_movements sm
         JOIN stock_items si ON si.id = sm.stock_item_id
         LEFT JOIN app_users u ON u.id = sm.created_by
         WHERE sm.stock_purchase_id = $1 AND sm.organization_id = $2 AND sm.deleted_at IS NULL
         ORDER BY sm.movement_date DESC, sm.id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT cm.*, CONCAT(t.first_name, ' ', t.last_name) AS tenant_name
         FROM cash_movements cm
         LEFT JOIN tenants t ON t.id = cm.tenant_id
         WHERE cm.stock_purchase_id = $1 AND cm.organization_id = $2 AND cm.deleted_at IS NULL
         ORDER BY cm.movement_date DESC, cm.id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT id, purchase_id, file_name, storage_path, mime_type, file_size, created_at
         FROM purchase_attachments
         WHERE purchase_id = $1 AND organization_id = $2 AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC`,
        [id, this.context.organizationId()],
      ),
    ]);

    const receiptIds = receipts.rows.map((entry) => Number(entry.id));
    const receiptLines = receiptIds.length
      ? await this.db.query(
          `SELECT sprl.*, spr.receipt_number, spr.receipt_date, si.code AS item_code, si.name AS item_name, si.unit
           FROM stock_purchase_receipt_lines sprl
           JOIN stock_purchase_receipts spr ON spr.id = sprl.stock_purchase_receipt_id
           JOIN stock_items si ON si.id = sprl.stock_item_id
           WHERE sprl.organization_id = $1 AND sprl.deleted_at IS NULL AND sprl.stock_purchase_receipt_id = ANY($2::INT[])
           ORDER BY spr.receipt_date DESC, sprl.id DESC`,
          [this.context.organizationId(), receiptIds],
        )
      : { rows: [] };

    return {
      ...row,
      lines: lines.rows,
      receipts: receipts.rows,
      receipt_lines: receiptLines.rows,
      payments: payments.rows,
      timeline: timeline.rows,
      stock_movements: stockMovements.rows,
      cash_movements: cashMovements.rows,
      attachments: attachments.rows,
    };
  }

  async suppliers() {
    const { rows } = await this.db.query(
      `SELECT *
       FROM suppliers
       WHERE organization_id = $1
         AND deleted_at IS NULL
       ORDER BY LOWER(name), id`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async supplier(id: number) {
    const { rows } = await this.db.query(
      `SELECT *
       FROM suppliers
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Supplier');
  }

  async createSupplier(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const supplierCode = await this.nextSupplierCode(client);
      const name = String(body.name ?? body.company_name ?? '').trim();
      if (!name) {
        throw new BadRequestException('Le nom du fournisseur est obligatoire');
      }
      const { rows } = await client.query(
        `INSERT INTO suppliers
         (supplier_code, supplier_type, name, company_name, contact_person, phone, secondary_phone, email, address,
          tax_number, national_id, rccm, payment_terms, notes, status, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING *`,
        [
          supplierCode,
          String(body.supplier_type ?? 'COMPANY').toUpperCase() === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'COMPANY',
          name,
          String(body.company_name ?? '').trim() || null,
          String(body.contact_person ?? '').trim() || null,
          String(body.phone ?? '').trim() || null,
          String(body.secondary_phone ?? '').trim() || null,
          String(body.email ?? '').trim() || null,
          String(body.address ?? '').trim() || null,
          String(body.tax_number ?? '').trim() || null,
          String(body.national_id ?? '').trim() || null,
          String(body.rccm ?? '').trim() || null,
          String(body.payment_terms ?? '').trim() || null,
          String(body.notes ?? '').trim() || null,
          String(body.status ?? 'ACTIVE').toUpperCase() === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
          this.context.organizationId(),
        ],
      );
      return rows[0];
    });
  }

  async updateSupplier(id: number, body: Record<string, unknown>) {
    const keys = [
      'supplier_type',
      'name',
      'company_name',
      'contact_person',
      'phone',
      'secondary_phone',
      'email',
      'address',
      'tax_number',
      'national_id',
      'rccm',
      'payment_terms',
      'notes',
      'status',
    ].filter((key) => body[key] !== undefined);
    if (!keys.length) {
      throw new BadRequestException('No data provided');
    }
    const normalizedBody = {
      ...body,
      supplier_type: String(body.supplier_type ?? '').toUpperCase() === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'COMPANY',
      status: String(body.status ?? '').toUpperCase() === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
    };
    return this.updateById('suppliers', id, normalizedBody, keys);
  }

  async createStockPurchase(body: Record<string, unknown>) {
    const lines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
    if (!lines.length) throw new BadRequestException('Ajoutez au moins un article');
    const purchaseId = await this.db.transaction(async (client) => {
      const paymentType = String(body.payment_type ?? 'DEFERRED').toUpperCase();
      const receiptStatus = String(body.receipt_status ?? 'PENDING').toUpperCase();
      const dueDate = String(body.due_date ?? '').trim() || null;
      if (!['CASH', 'PARTIAL', 'DEFERRED'].includes(paymentType)) {
        throw new BadRequestException('Type de paiement invalide');
      }
      if (!['PENDING', 'RECEIVED'].includes(receiptStatus)) {
        throw new BadRequestException('Statut de reception invalide');
      }
      const purchaseNumber = await this.nextStockPurchaseNumber(client);
      const supplier = await this.requireSupplier(client, Number(body.supplier_id ?? 0));
      const normalizedLines = await this.normalizeStockPurchaseLines(client, lines);
      const subtotalAmount = normalizedLines.reduce((sum, line) => sum + Number(line.line_total), 0);
      const taxAmount = Number(body.tax_amount ?? 0);
      const discountAmount = Number(body.discount_amount ?? 0);
      const totalAmount = subtotalAmount + taxAmount - discountAmount;
      let initialPaidAmount = 0;
      if (paymentType === 'CASH') initialPaidAmount = totalAmount;
      if (paymentType === 'PARTIAL') initialPaidAmount = Number(body.initial_payment_amount ?? 0);
      if (initialPaidAmount < 0 || initialPaidAmount > totalAmount) {
        throw new BadRequestException('Montant paye initial invalide');
      }
      const { rows } = await client.query(
        `INSERT INTO stock_purchases
         (purchase_number, purchase_date, supplier_id, supplier_name, supplier_reference, store, payment_terms, payment_method,
          payment_type, due_date, subtotal_amount, tax_amount, discount_amount, total_amount, paid_amount,
          outstanding_amount, purchase_status, reception_status, payment_status, observations, created_by, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'OPEN', 'PENDING', $17, $18, $19, $20)
         RETURNING *`,
        [
          purchaseNumber,
          body.purchase_date ?? new Date().toISOString().slice(0, 10),
          supplier.id,
          supplier.name,
          body.supplier_reference ?? null,
          body.store ?? null,
          body.payment_terms ?? supplier.payment_terms ?? null,
          body.payment_method ?? null,
          paymentType,
          dueDate,
          subtotalAmount,
          taxAmount,
          discountAmount,
          totalAmount,
          0,
          totalAmount,
          'UNPAID',
          body.observations ?? null,
          this.context.userId() ?? 1,
          this.context.organizationId(),
        ],
      );
      const purchase = rows[0];
      const createdLines: Array<Record<string, unknown>> = [];
      for (const line of normalizedLines) {
        const lineInsert = await client.query(
          `INSERT INTO stock_purchase_lines
           (stock_purchase_id, stock_item_id, quantity, received_quantity, unit_price, line_total, organization_id)
           VALUES ($1, $2, $3, 0, $4, $5, $6)
           RETURNING *`,
          [purchase.id, line.stock_item_id, line.quantity, line.unit_price, line.line_total, this.context.organizationId()],
        );
        createdLines.push(lineInsert.rows[0]);
      }
      await this.addStockPurchaseTimeline(client, purchase.id, 'CREATED', 'Achat fournisseur', `Bon ${purchaseNumber} cree`);
      if (receiptStatus === 'RECEIVED') {
        await this.receiveStockPurchaseInTransaction(client, purchase, {
          receipt_date: body.purchase_date ?? new Date().toISOString().slice(0, 10),
          receiver_name: null,
          store: body.store ?? null,
          notes: body.observations ?? `Reception immediate ${purchaseNumber}`,
          lines: createdLines.map((line) => ({
            stock_purchase_line_id: line.id,
            quantity_received: line.quantity,
          })),
        }, createdLines);
      }
      if (initialPaidAmount > 0) {
        const payment = await this.recordStockPurchasePaymentInTransaction(client, purchase.id, {
          amount: initialPaidAmount,
          payment_date: body.purchase_date ?? new Date().toISOString().slice(0, 10),
          payment_method: body.payment_method ?? null,
          reference: purchaseNumber,
          notes: paymentType === 'CASH' ? 'Paiement comptant achat fournisseur' : 'Paiement partiel achat fournisseur',
        }, true);
        const updatedPurchase = await client.query(
          `SELECT *
           FROM stock_purchases
           WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
          [purchase.id, this.context.organizationId()],
        );
        await this.addStockPurchaseTimeline(client, purchase.id, 'PAYMENT', 'Paiement fournisseur', `Paiement initial ${initialPaidAmount.toFixed(2)} USD`);
        return requireRow(updatedPurchase.rows[0], 'Stock purchase').id;
      }
      return Number(purchase.id);
    });
    return this.stockPurchaseDetail(Number(purchaseId));
  }

  async receiveStockPurchase(id: number, body: Record<string, unknown>) {
    const lines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
    if (!lines.length) throw new BadRequestException('Ajoutez au moins une ligne de reception');
    await this.db.transaction(async (client) => {
      const purchase = await client.query(
        `SELECT * FROM stock_purchases
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
         FOR UPDATE`,
        [id, this.context.organizationId()],
      );
      const purchaseRow = requireRow(purchase.rows[0], 'Stock purchase');
      if (purchaseRow.purchase_status === 'CANCELLED') throw new BadRequestException('Cet achat est annule');
      await this.receiveStockPurchaseInTransaction(client, purchaseRow, body);
    });
    return this.stockPurchaseDetail(id);
  }

  async listPurchaseAttachments(id: number) {
    await this.stockPurchaseDetail(id);
    const { rows } = await this.db.query(
      `SELECT id, purchase_id, file_name, mime_type, file_size, created_at
       FROM purchase_attachments
       WHERE purchase_id = $1 AND organization_id = $2 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC`,
      [id, this.context.organizationId()],
    );
    return rows;
  }

  async uploadPurchaseAttachment(id: number, file: any) {
    await this.stockPurchaseDetail(id);
    this.validatePurchaseAttachmentFile(file);
    const fileName = this.originalFileName(file.originalname ?? file.originalName ?? file.name ?? 'piece-jointe');
    const storagePath = this.purchaseAttachmentStoragePath(id, fileName);
    await this.uploadPurchaseAttachmentToStorage(storagePath, file);
    try {
      const { rows } = await this.db.query(
        `INSERT INTO purchase_attachments
         (organization_id, purchase_id, file_name, storage_path, mime_type, file_size, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, purchase_id, file_name, mime_type, file_size, created_at`,
        [this.context.organizationId(), id, fileName, storagePath, file.mimetype, Number(file.size ?? 0), this.context.userId() ?? 1],
      );
      return rows[0];
    } catch (error) {
      await this.deletePurchaseAttachmentStorage(storagePath);
      throw error;
    }
  }

  async downloadPurchaseAttachment(purchaseId: number, attachmentId: number) {
    const { rows } = await this.db.query(
      `SELECT file_name, storage_path, mime_type
       FROM purchase_attachments
       WHERE id = $1 AND purchase_id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
      [attachmentId, purchaseId, this.context.organizationId()],
    );
    const row = requireRow(rows[0], 'Purchase attachment');
    return this.downloadPurchaseAttachmentStorage(String(row.storage_path), String(row.file_name), String(row.mime_type));
  }

  async deletePurchaseAttachment(purchaseId: number, attachmentId: number) {
    const { rows } = await this.db.query(
      `SELECT id, storage_path
       FROM purchase_attachments
       WHERE id = $1 AND purchase_id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
      [attachmentId, purchaseId, this.context.organizationId()],
    );
    const row = requireRow(rows[0], 'Purchase attachment');
    await this.db.query(
      `UPDATE purchase_attachments
       SET deleted_at = NOW()
       WHERE id = $1 AND purchase_id = $2 AND organization_id = $3`,
      [attachmentId, purchaseId, this.context.organizationId()],
    );
    await this.deletePurchaseAttachmentStorage(String(row.storage_path));
    return { success: true };
  }

  async payStockPurchase(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const payment = await this.recordStockPurchasePaymentInTransaction(client, id, body, true);
      await this.addStockPurchaseTimeline(client, id, 'PAYMENT', 'Paiement fournisseur', `${Number(body.amount ?? 0).toFixed(2)} USD enregistre`);
      return payment;
    });
  }

  async createStockItem(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`stock-item-code-${this.context.organizationId()}`]);
      const nextId = await client.query(`SELECT nextval('stock_items_id_seq')::INT AS value`);
      const id = nextId.rows[0].value;
      const nextCode = await client.query(
        `SELECT COALESCE(MAX(NULLIF(regexp_replace(code, '[^0-9]', '', 'g'), '')::INT), 0) + 1 AS value
         FROM stock_items
         WHERE organization_id = $1`,
        [this.context.organizationId()],
      );
      const providedCode = String(body.code ?? '').trim();
      const code = providedCode && !providedCode.toLowerCase().includes('automatique')
        ? providedCode
        : `ART-${String(nextCode.rows[0]?.value ?? 1).padStart(5, '0')}`;
      const initialQuantity = Number(body.current_quantity ?? 0);
      const { rows } = await client.query(
        `INSERT INTO stock_items
         (id, code, name, description, category, unit, current_quantity, minimum_quantity, purchase_price,
          average_purchase_price, observations, status, organization_id, store, barcode, supplier_reference,
          supplier_name, brand, model, photo_file_name, attachment_file_name)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         RETURNING *`,
        [
          id,
          code,
          body.name,
          body.description ?? null,
          body.category ?? 'Autres',
          body.unit ?? 'piece',
          Number(body.minimum_quantity ?? 0),
          Number(body.purchase_price ?? body.average_purchase_price ?? 0),
          body.observations ?? null,
          body.status ?? 'ACTIVE',
          this.context.organizationId(),
          body.store ?? null,
          body.barcode ?? null,
          body.supplier_reference ?? null,
          body.supplier_name ?? null,
          body.brand ?? null,
          body.model ?? null,
          body.photo_file_name ?? null,
          body.attachment_file_name ?? null,
        ],
      );
      if (initialQuantity > 0) {
        await this.createStockMovementInTransaction(client, {
          stock_item_id: id,
          type: 'INVENTORY',
          quantity: initialQuantity,
          movement_date: new Date().toISOString().slice(0, 10),
          source: 'INITIAL_STOCK',
          reference: `INIT-${code}`,
          notes: 'Stock initial',
          unit_price: Number(body.purchase_price ?? body.average_purchase_price ?? 0),
        });
      }
      return { ...rows[0], current_quantity: initialQuantity };
    });
  }

  async updateStockItem(id: number, body: Record<string, unknown>) {
    const keys = ['code', 'name', 'description', 'category', 'unit', 'minimum_quantity', 'purchase_price', 'average_purchase_price',
      'observations', 'status', 'store', 'barcode', 'supplier_reference', 'supplier_name', 'brand', 'model',
      'photo_file_name', 'attachment_file_name'].filter(
      (key) => body[key] !== undefined,
    );
    if (!keys.length) throw new BadRequestException('No data provided');
    const assignments = keys.map((key, index) => `${key} = $${index + 2}`);
    const { rows } = await this.db.query(
      `UPDATE stock_items SET ${assignments.join(', ')}, updated_at = NOW()
       WHERE id = $1 AND organization_id = $${keys.length + 2} AND deleted_at IS NULL RETURNING *`,
      [id, ...keys.map((key) => body[key]), this.context.organizationId()],
    );
    return requireRow(rows[0], 'Stock item');
  }

  async deactivateStockItem(id: number) {
    const { rows } = await this.db.query(
      `UPDATE stock_items SET status = 'INACTIVE', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Stock item');
  }

  async reactivateStockItem(id: number) {
    const { rows } = await this.db.query(
      `UPDATE stock_items SET status = 'ACTIVE', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Stock item');
  }

  async deleteStockItem(id: number) {
    return this.db.transaction(async (client) => {
      const item = await client.query(
        `SELECT id FROM stock_items WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [id, this.context.organizationId()],
      );
      requireRow(item.rows[0], 'Stock item');

      const history = await client.query(
        `SELECT
           EXISTS(SELECT 1 FROM stock_movements WHERE stock_item_id = $1 AND organization_id = $2 AND deleted_at IS NULL) AS has_movements,
           EXISTS(SELECT 1 FROM inventory_count_lines WHERE stock_item_id = $1 AND organization_id = $2 AND deleted_at IS NULL) AS has_inventory,
           EXISTS(SELECT 1 FROM stock_purchase_lines WHERE stock_item_id = $1 AND organization_id = $2 AND deleted_at IS NULL) AS has_purchases,
           EXISTS(SELECT 1 FROM stock_document_lines WHERE stock_item_id = $1 AND organization_id = $2 AND deleted_at IS NULL) AS has_documents`,
        [id, this.context.organizationId()],
      );
      const row = history.rows[0] ?? {};
      if (row.has_movements || row.has_inventory || row.has_purchases || row.has_documents) {
        throw new ConflictException("Cet article possède un historique et ne peut pas être supprimé. Vous pouvez le désactiver.");
      }

      await client.query(`DELETE FROM stock_items WHERE id = $1 AND organization_id = $2`, [id, this.context.organizationId()]);
      return { deleted: true };
    });
  }

  createStockEntry(body: Record<string, unknown>) {
    if (Array.isArray(body.lines)) return this.createStockDocument('ENTRY', body);
    return this.createStockMovement({ ...body, type: 'IN', source: 'STOCK_ENTRY' });
  }

  createStockExit(body: Record<string, unknown>) {
    if (Array.isArray(body.lines)) return this.createStockDocument('EXIT', body);
    return this.createStockMovement({ ...body, type: 'OUT', source: 'STOCK_EXIT' });
  }

  async createStockDocument(documentType: 'ENTRY' | 'EXIT', body: Record<string, unknown>) {
    const lines = Array.isArray(body.lines) ? body.lines as Array<Record<string, unknown>> : [];
    if (!lines.length) throw new BadRequestException('Ajoutez au moins un article');
    return this.db.transaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`stock-document-${this.context.organizationId()}-${documentType}`]);
      const prefix = documentType === 'ENTRY' ? 'ES' : 'SO';
      const sequence = await client.query(
        `SELECT COALESCE(MAX(NULLIF(regexp_replace(document_number, '[^0-9]', '', 'g'), '')::INT), 0) + 1 AS value
         FROM stock_documents
         WHERE organization_id = $1 AND document_type = $2`,
        [this.context.organizationId(), documentType],
      );
      const documentNumber = `${prefix}-${String(sequence.rows[0].value).padStart(6, '0')}`;
      const document = await client.query(
        `INSERT INTO stock_documents
         (document_number, document_type, document_date, supplier, supplier_reference, store, reference,
          reason, observations, attachment_file_name, attachment_file_url, created_by, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [
          documentNumber,
          documentType,
          body.document_date ?? new Date().toISOString().slice(0, 10),
          body.supplier ?? null,
          body.supplier_reference ?? null,
          body.store ?? null,
          body.reference ?? null,
          body.reason ?? null,
          body.observations ?? null,
          body.attachment_file_name ?? null,
          body.attachment_file_url ?? null,
          this.context.userId() ?? 1,
          this.context.organizationId(),
        ],
      );
      const movements: Record<string, unknown>[] = [];
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const quantity = Number(line.quantity ?? 0);
        if (quantity <= 0) throw new BadRequestException(`Ligne ${index + 1}: la quantité doit être positive`);
        const item = await client.query(
          `SELECT id, name, current_quantity, status
           FROM stock_items
           WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [line.stock_item_id, this.context.organizationId()],
        );
        const itemRow = requireRow(item.rows[0], `Article ligne ${index + 1}`);
        if (documentType === 'EXIT' && quantity > Number(itemRow.current_quantity)) {
          throw new BadRequestException(
            `Ligne ${index + 1} - ${itemRow.name}: stock insuffisant (${itemRow.current_quantity} disponible)`,
          );
        }
        const unitPrice = Number(line.unit_price ?? 0);
        await client.query(
          `INSERT INTO stock_document_lines
           (stock_document_id, stock_item_id, quantity, unit_price, line_total, organization_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [document.rows[0].id, line.stock_item_id, quantity, unitPrice, quantity * unitPrice, this.context.organizationId()],
        );
        movements.push(await this.createStockMovementInTransaction(client, {
          stock_item_id: line.stock_item_id,
          movement_number: `${documentNumber}-${String(index + 1).padStart(3, '0')}`,
          type: documentType === 'ENTRY' ? 'IN' : 'OUT',
          quantity,
          unit_price: unitPrice,
          movement_date: document.rows[0].document_date,
          source: documentType === 'ENTRY' ? 'STOCK_ENTRY' : 'STOCK_EXIT',
          reference: documentNumber,
          supplier: body.supplier ?? null,
          destination: body.store ?? null,
          notes: body.observations ?? null,
          reason: body.reason ?? null,
          attachment_file_name: body.attachment_file_name ?? null,
          stock_document_id: document.rows[0].id,
        }));
      }
      return {
        ...document.rows[0],
        lines_count: lines.length,
        total: lines.reduce((sum, line) => sum + Number(line.quantity ?? 0) * Number(line.unit_price ?? 0), 0),
        movements,
      };
    });
  }

  createMaintenanceStockConsumption(body: Record<string, unknown>) {
    const lines = Array.isArray(body.lines) ? body.lines as Array<Record<string, unknown>> : null;
    if (Array.isArray(lines)) {
      if (!lines.length) {
        throw new BadRequestException('Ajoutez au moins un article à consommer.');
      }
      return this.db.transaction(async (client) => {
        const movements: Record<string, unknown>[] = [];
        const movementPrefix = `MNT-${body.maintenance_request_id ?? Date.now()}-${Date.now().toString().slice(-6)}`;
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          movements.push(await this.createStockMovementInTransaction(client, {
            ...line,
            movement_number: `${movementPrefix}-${String(index + 1).padStart(2, '0')}`,
            type: 'OUT',
            source: 'MAINTENANCE',
            destination: 'Maintenance',
            maintenance_reference: body.maintenance_reference ?? body.reference ?? movementPrefix,
            maintenance_request_id: body.maintenance_request_id ?? null,
            notes: line.observation ?? line.comment ?? line.notes ?? line.reason ?? body.comment ?? body.notes ?? 'Consommation maintenance',
          }));
        }
        if (body.maintenance_request_id) {
          const totalCost = movements.reduce((sum, movement) => sum + Number((movement as Record<string, unknown>).quantity ?? 0) * Number((movement as Record<string, unknown>).unit_price ?? 0), 0);
          await this.addMaintenanceTimeline(client, Number(body.maintenance_request_id), 'STOCK', 'Consommation de stock', this.maintenanceStockTimelineDetails(movements.length, totalCost));
        }
        return { lines: movements, total_cost: movements.reduce((sum, movement) => sum + Number((movement as Record<string, unknown>).quantity ?? 0) * Number((movement as Record<string, unknown>).unit_price ?? 0), 0) };
      });
    }
    return this.createStockMovement({
      ...body,
      type: 'OUT',
      source: 'MAINTENANCE',
      destination: 'Maintenance',
      maintenance_reference: body.maintenance_reference ?? body.reference ?? null,
      maintenance_request_id: body.maintenance_request_id ?? null,
      notes: body.comment ?? body.notes ?? 'Consommation maintenance',
    });
  }

  private async validateMaintenanceRequestPayload(
    client: PoolClient,
    body: Record<string, unknown>,
    current?: Record<string, unknown> | null,
  ) {
    const title = body.title === undefined ? String(current?.title ?? '') : String(body.title ?? '').trim();
    if (!title) throw new BadRequestException('Le titre est obligatoire');

    const description = body.description === undefined ? String(current?.description ?? '') : String(body.description ?? '').trim();
    if (!description) throw new BadRequestException('La description est obligatoire');

    const category = body.category === undefined ? String(current?.category ?? '') : String(body.category ?? '').trim();
    if (!category) throw new BadRequestException('La catégorie est obligatoire');
    await this.assertMaintenanceCategoryExists(client, category, current?.category ? String(current.category) : null);

    const priority = body.priority === undefined ? String(current?.priority ?? 'NORMAL') : String(body.priority ?? '').trim().toUpperCase();
    if (!['LOW', 'NORMAL', 'HIGH', 'URGENT'].includes(priority)) {
      throw new BadRequestException('Priorité de maintenance invalide');
    }

    const buildingId = this.normalizeMaintenanceEntityId(body.building_id ?? current?.building_id ?? null, 'building_id');
    const unitId = this.normalizeMaintenanceEntityId(body.unit_id ?? current?.unit_id ?? null, 'unit_id');
    const leaseId = this.normalizeMaintenanceEntityId(body.lease_id ?? current?.lease_id ?? null, 'lease_id');
    const tenantId = this.normalizeMaintenanceEntityId(body.tenant_id ?? current?.tenant_id ?? null, 'tenant_id');

    const building = buildingId ? await this.requireMaintenanceScopedEntity(client, 'buildings', buildingId, 'Immeuble') : null;
    const unit = unitId ? await this.requireMaintenanceScopedEntity(client, 'units', unitId, 'Unité') : null;
    const lease = leaseId ? await this.requireMaintenanceScopedEntity(client, 'leases', leaseId, 'Bail') : null;
    const tenant = tenantId ? await this.requireMaintenanceScopedEntity(client, 'tenants', tenantId, 'Locataire') : null;

    if (building && unit && Number(unit.building_id ?? 0) !== buildingId) {
      throw new BadRequestException("L'unité sélectionnée n'appartient pas à l'immeuble choisi");
    }
    if (lease && unit && Number(lease.unit_id ?? 0) !== unitId) {
      throw new BadRequestException("Le bail sélectionné n'appartient pas à l'unité choisie");
    }
    if (lease && tenant && Number(lease.tenant_id ?? 0) !== tenantId) {
      throw new BadRequestException("Le bail sélectionné n'appartient pas au locataire choisi");
    }
    if (unit && tenantId && unit.tenant_id && Number(unit.tenant_id) !== tenantId) {
      throw new BadRequestException("Le locataire sélectionné ne correspond pas à l'unité choisie");
    }

    const estimatedCost = this.normalizeMaintenanceNumeric(body.estimated_cost ?? current?.estimated_cost ?? 0, 'estimated_cost', true);
    const reportedAt = body.reported_at === undefined ? current?.reported_at ?? null : this.normalizeMaintenanceDate(body.reported_at, 'reported_at');
    const dueDate = body.due_date === undefined ? current?.due_date ?? null : this.normalizeMaintenanceDate(body.due_date, 'due_date');
    if (reportedAt && dueDate && new Date(String(dueDate)).getTime() < new Date(String(reportedAt)).getTime()) {
      throw new BadRequestException("La date d'échéance doit être postérieure à la date du signalement");
    }

    return {
      title,
      description,
      category,
      priority,
      buildingId,
      unitId,
      leaseId,
      tenantId,
      reportedAt,
      dueDate,
      estimatedCost,
    };
  }

  private async validateMaintenanceDiagnosisPayload(client: PoolClient, body: Record<string, unknown>) {
    const estimatedCost = this.normalizeMaintenanceNumeric(body.estimated_cost ?? 0, 'estimated_cost', true);
    const estimatedHours = this.normalizeMaintenanceNumeric(body.estimated_hours ?? 0, 'estimated_hours', true);
    const recommendedTechnician = this.normalizeMaintenanceEntityId(body.recommended_technician ?? null, 'recommended_technician');
    if (recommendedTechnician) {
      await this.requireMaintenanceScopedEntity(client, 'employees', recommendedTechnician, 'Employé');
    }
    return { estimatedCost, estimatedHours, recommendedTechnician };
  }

  private async validateMaintenanceAssignmentPayload(client: PoolClient, body: Record<string, unknown>) {
    const employeeId = this.normalizeMaintenanceEntityId(body.employee_id ?? null, 'employee_id');
    const externalProvider = String(body.external_provider ?? '').trim() || null;
    if (!employeeId && !externalProvider) {
      throw new BadRequestException("Sélectionnez un technicien interne ou un prestataire externe");
    }
    if (employeeId && externalProvider) {
      throw new BadRequestException("Choisissez soit un technicien interne, soit un prestataire externe");
    }
    if (employeeId) {
      await this.requireMaintenanceScopedEntity(client, 'employees', employeeId, 'Employé');
    }
    const plannedDate = this.normalizeMaintenanceDate(body.planned_date ?? null, 'planned_date');
    const plannedTime = this.normalizeMaintenanceTime(body.planned_time ?? null, 'planned_time');
    const notes = body.notes === undefined || body.notes === null ? null : String(body.notes).trim();
    if (notes && notes.length > 2000) {
      throw new BadRequestException("Les notes d'affectation sont trop longues");
    }
    return { employeeId, externalProvider, plannedDate, plannedTime, notes };
  }

  private validateMaintenanceExpensePayload(body: Record<string, unknown>) {
    const lines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [body];
    if (!lines.length) throw new BadRequestException('Aucune ligne de dépense fournie');
    const paymentMethod = body.payment_method ? String(body.payment_method).trim().toUpperCase() : null;
    if (paymentMethod && !['CASH', 'BANK', 'MOBILE_MONEY'].includes(paymentMethod)) {
      throw new BadRequestException('Moyen de paiement de maintenance invalide');
    }
    return lines.map((line, index) => {
      const amount = this.normalizeMaintenanceNumeric(line.amount ?? 0, `lines[${index}].amount`, false);
      const category = String(line.category ?? body.category ?? '').trim();
      if (!category) throw new BadRequestException(`Ligne ${index + 1}: la catégorie est obligatoire`);
      const expenseDate = this.normalizeMaintenanceDate(line.expense_date ?? body.expense_date ?? new Date().toISOString().slice(0, 10), `lines[${index}].expense_date`);
      return { line, amount, category, expenseDate };
    });
  }

  private async validateMaintenanceDocumentPayload(client: PoolClient, id: number, body: Record<string, unknown>) {
    await this.requireMaintenanceRequest(client, id);
    const fileName = String(body.file_name ?? '').trim();
    if (!fileName) throw new BadRequestException('Le nom du document est obligatoire');
    const fileUrl = body.file_url === undefined || body.file_url === null ? null : String(body.file_url).trim();
    const documentType = String(body.document_type ?? 'OTHER').trim() || 'OTHER';
    return { fileName, fileUrl, documentType };
  }

  private normalizeMaintenanceEntityId(value: unknown, fieldName: string) {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new BadRequestException(`Identifiant invalide pour ${fieldName}`);
    }
    return parsed;
  }

  private normalizeMaintenanceNumeric(value: unknown, fieldName: string, allowZero: boolean) {
    const parsed = Number(value ?? 0);
    if (!Number.isFinite(parsed)) {
      throw new BadRequestException(`Valeur numérique invalide pour ${fieldName}`);
    }
    if (allowZero ? parsed < 0 : parsed <= 0) {
      throw new BadRequestException(allowZero ? `La valeur de ${fieldName} ne peut pas être négative` : `La valeur de ${fieldName} doit être strictement positive`);
    }
    return parsed;
  }

  private normalizeMaintenanceDate(value: unknown, fieldName: string) {
    if (value === undefined || value === null || value === '') return null;
    const text = String(value).trim();
    const date = new Date(text);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(`Date invalide pour ${fieldName}`);
    }
    return text;
  }

  private normalizeMaintenanceTime(value: unknown, fieldName: string) {
    if (value === undefined || value === null || value === '') return null;
    const text = String(value).trim();
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(text)) {
      throw new BadRequestException(`Heure invalide pour ${fieldName}`);
    }
    return text;
  }

  private async requireMaintenanceScopedEntity(client: PoolClient, table: string, id: number, label: string) {
    const { rows } = await client.query(
      `SELECT * FROM ${table} WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], label);
  }

  private async requireMaintenanceRequest(client: PoolClient, id: number) {
    const { rows } = await client.query(
      `SELECT * FROM maintenance_requests WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Maintenance request');
  }

  private async assertMaintenanceCategoryExists(client: PoolClient, category: string, allowedHistorical?: string | null) {
    const normalized = category.trim().toLowerCase();
    if (allowedHistorical && allowedHistorical.trim().toLowerCase() === normalized) {
      return;
    }
    const { rows } = await client.query(
      `SELECT id FROM maintenance_categories
       WHERE organization_id = $1
         AND deleted_at IS NULL
         AND status = 'ACTIVE'
         AND LOWER(name) = $2
       LIMIT 1`,
      [this.context.organizationId(), normalized],
    );
    if (!rows[0]) {
      throw new BadRequestException('Catégorie de maintenance invalide');
    }
  }

  private maintenanceStockTimelineDetails(count: number, totalCost: number) {
    const label = count > 1 ? 'articles consommés' : 'article consommé';
    return `${count} ${label} pour ${this.formatMaintenanceUsd(totalCost)}`;
  }

  private maintenanceExpenseTimelineDetails(count: number) {
    const label = count > 1 ? 'dépenses enregistrées' : 'dépense enregistrée';
    return `${count} ${label}`;
  }

  private formatMaintenanceUsd(value: number) {
    return `${Number(value ?? 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
  }

  maintenanceCategories() {
    return this.findAll('maintenance_categories', 'name');
  }

  async maintenanceDashboard(filters: Record<string, unknown> = {}) {
    const organizationId = this.context.organizationId();
    const period = String(filters.period ?? '30d');
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const startOfYear = `${now.getFullYear()}-01-01`;
    const startDate = filters.start ? String(filters.start).slice(0, 10) : (
      period === 'today' ? today :
      period === '7d' ? new Date(now.getTime() - 6 * 86400000).toISOString().slice(0, 10) :
      period === 'year' ? startOfYear :
      period === 'custom' ? null :
      new Date(now.getTime() - 29 * 86400000).toISOString().slice(0, 10)
    );
    const endDate = filters.end ? String(filters.end).slice(0, 10) : today;
    const values: unknown[] = [organizationId];
    const clauses = ['mr.organization_id = $1', 'mr.deleted_at IS NULL'];
    if (startDate) {
      values.push(startDate);
      clauses.push(`mr.reported_at::DATE >= $${values.length}`);
    }
    if (endDate) {
      values.push(endDate);
      clauses.push(`mr.reported_at::DATE <= $${values.length}`);
    }
    const addNumericFilter = (field: string, value: unknown) => {
      if (value === undefined || value === null || value === '') return;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) return;
      values.push(parsed);
      clauses.push(`${field} = $${values.length}`);
    };
    addNumericFilter('mr.building_id', filters.building_id);
    addNumericFilter('mr.assigned_employee_id', filters.employee_id);
    if (filters.priority) {
      values.push(String(filters.priority));
      clauses.push(`mr.priority = $${values.length}`);
    }
    if (filters.status) {
      values.push(String(filters.status));
      clauses.push(`mr.status = $${values.length}`);
    }
    const whereSql = clauses.join(' AND ');
    const baseSql = `
      WITH request_costs AS (
        SELECT mr.id,
               COALESCE(exp.total_expenses, 0)::FLOAT AS expenses_total,
               COALESCE(stock.total_stock_cost, 0)::FLOAT AS stock_cost_total
        FROM maintenance_requests mr
        LEFT JOIN (
          SELECT maintenance_request_id, SUM(amount) AS total_expenses
          FROM maintenance_expenses
          WHERE organization_id = $1 AND deleted_at IS NULL AND status <> 'REJECTED'
          GROUP BY maintenance_request_id
        ) exp ON exp.maintenance_request_id = mr.id
        LEFT JOIN (
          SELECT maintenance_request_id, SUM(quantity * unit_price) AS total_stock_cost
          FROM stock_movements
          WHERE organization_id = $1 AND deleted_at IS NULL AND maintenance_request_id IS NOT NULL
          GROUP BY maintenance_request_id
        ) stock ON stock.maintenance_request_id = mr.id
        WHERE mr.organization_id = $1 AND mr.deleted_at IS NULL
      )
    `;
    const [summary, byStatus, byPriority, monthly, monthlyCosts, topBuildings, topTechnicians, recent, overdue] = await Promise.all([
      this.db.query(
        `${baseSql}
         SELECT
           COUNT(*)::INT AS total_requests,
           COUNT(*) FILTER (WHERE mr.status NOT IN ('RESOLVED', 'VALIDATED', 'CLOSED', 'CANCELLED'))::INT AS open_requests,
           COUNT(*) FILTER (WHERE mr.status IN ('ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'))::INT AS in_progress,
           COUNT(*) FILTER (WHERE mr.status IN ('RESOLVED', 'VALIDATED'))::INT AS resolved,
           COUNT(*) FILTER (WHERE mr.status = 'CLOSED')::INT AS closed,
           COUNT(*) FILTER (WHERE mr.priority = 'URGENT')::INT AS critical_priority,
           COUNT(*) FILTER (WHERE mr.priority = 'HIGH')::INT AS high_priority,
           COUNT(*) FILTER (WHERE mr.reported_at::DATE = CURRENT_DATE)::INT AS interventions_today,
           COUNT(*) FILTER (WHERE DATE_TRUNC('month', mr.reported_at) = DATE_TRUNC('month', CURRENT_DATE))::INT AS interventions_this_month,
           COALESCE(AVG(EXTRACT(EPOCH FROM (mr.resolved_at - mr.reported_at)) / 3600) FILTER (WHERE mr.resolved_at IS NOT NULL), 0)::FLOAT AS average_resolution_hours,
           COALESCE(SUM(rc.expenses_total + rc.stock_cost_total), 0)::FLOAT AS total_cost,
           COALESCE(SUM(rc.stock_cost_total), 0)::FLOAT AS stock_cost,
           COALESCE(SUM(rc.expenses_total), 0)::FLOAT AS expenses_cost
         FROM maintenance_requests mr
         JOIN request_costs rc ON rc.id = mr.id
         WHERE ${whereSql}`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT mr.status, COUNT(*)::INT AS count
         FROM maintenance_requests mr
         JOIN request_costs rc ON rc.id = mr.id
         WHERE ${whereSql}
         GROUP BY mr.status`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT mr.priority, COUNT(*)::INT AS count
         FROM maintenance_requests mr
         JOIN request_costs rc ON rc.id = mr.id
         WHERE ${whereSql}
         GROUP BY mr.priority`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT TO_CHAR(months.month, 'YYYY-MM') AS month,
                COUNT(mr.id)::INT AS intervention_count
         FROM generate_series(DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '11 months', DATE_TRUNC('month', CURRENT_DATE), INTERVAL '1 month') months(month)
         LEFT JOIN maintenance_requests mr ON DATE_TRUNC('month', mr.reported_at) = months.month AND ${whereSql}
         LEFT JOIN request_costs rc ON rc.id = mr.id
         GROUP BY months.month
         ORDER BY months.month`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT TO_CHAR(months.month, 'YYYY-MM') AS month,
                COALESCE(SUM(rc.stock_cost_total), 0)::FLOAT AS stock_cost,
                COALESCE(SUM(rc.expenses_total), 0)::FLOAT AS expenses_cost,
                COALESCE(SUM(rc.stock_cost_total + rc.expenses_total), 0)::FLOAT AS total_cost
         FROM generate_series(DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '11 months', DATE_TRUNC('month', CURRENT_DATE), INTERVAL '1 month') months(month)
         LEFT JOIN maintenance_requests mr ON DATE_TRUNC('month', mr.reported_at) = months.month AND ${whereSql}
         LEFT JOIN request_costs rc ON rc.id = mr.id
         GROUP BY months.month
         ORDER BY months.month`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT COALESCE(b.name, 'Non renseigné') AS building_name,
                COUNT(mr.id)::INT AS intervention_count,
                COALESCE(SUM(rc.expenses_total + rc.stock_cost_total), 0)::FLOAT AS total_cost
         FROM maintenance_requests mr
         JOIN request_costs rc ON rc.id = mr.id
         LEFT JOIN buildings b ON b.id = mr.building_id AND b.organization_id = mr.organization_id
         WHERE ${whereSql}
         GROUP BY b.name
         ORDER BY intervention_count DESC, total_cost DESC
         LIMIT 10`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT COALESCE(CONCAT(e.first_name, ' ', e.last_name), 'Non assigné') AS technician_name,
                COUNT(mr.id)::INT AS interventions_done,
                COUNT(*) FILTER (WHERE mr.status = 'CLOSED')::INT AS closed_interventions,
                COALESCE(AVG(EXTRACT(EPOCH FROM (mr.resolved_at - mr.reported_at)) / 3600) FILTER (WHERE mr.resolved_at IS NOT NULL), 0)::FLOAT AS average_resolution_hours
         FROM maintenance_requests mr
         JOIN request_costs rc ON rc.id = mr.id
         LEFT JOIN employees e ON e.id = mr.assigned_employee_id AND e.organization_id = mr.organization_id
         WHERE ${whereSql}
         GROUP BY e.first_name, e.last_name
         ORDER BY interventions_done DESC, closed_interventions DESC
         LIMIT 10`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT mr.id, mr.request_number, mr.reported_at, mr.title, mr.priority, mr.status,
                COALESCE(b.name, '-') AS building_name,
                COALESCE(CONCAT(e.first_name, ' ', e.last_name), '-') AS technician_name,
                (rc.expenses_total + rc.stock_cost_total)::FLOAT AS total_cost
         FROM maintenance_requests mr
         JOIN request_costs rc ON rc.id = mr.id
         LEFT JOIN buildings b ON b.id = mr.building_id AND b.organization_id = mr.organization_id
         LEFT JOIN employees e ON e.id = mr.assigned_employee_id AND e.organization_id = mr.organization_id
         WHERE ${whereSql}
         ORDER BY mr.reported_at DESC, mr.id DESC
         LIMIT 10`,
        values,
      ),
      this.db.query(
        `${baseSql}
         SELECT mr.id, mr.request_number, mr.title, mr.priority, mr.due_date,
                GREATEST(0, (CURRENT_DATE - mr.due_date::DATE))::INT AS days_overdue,
                COALESCE(b.name, '-') AS building_name,
                COALESCE(CONCAT(e.first_name, ' ', e.last_name), '-') AS technician_name
         FROM maintenance_requests mr
         JOIN request_costs rc ON rc.id = mr.id
         LEFT JOIN buildings b ON b.id = mr.building_id AND b.organization_id = mr.organization_id
         LEFT JOIN employees e ON e.id = mr.assigned_employee_id AND e.organization_id = mr.organization_id
         WHERE ${whereSql}
           AND mr.status NOT IN ('CLOSED', 'CANCELLED')
           AND mr.due_date IS NOT NULL
           AND mr.due_date::DATE < CURRENT_DATE
         ORDER BY days_overdue DESC, mr.due_date ASC
         LIMIT 10`,
        values,
      ),
    ]);
    return {
      filters: { period, start: startDate, end: endDate },
      kpis: summary.rows[0] ?? {},
      by_status: byStatus.rows,
      by_priority: byPriority.rows,
      monthly_interventions: monthly.rows,
      monthly_costs: monthlyCosts.rows,
      top_buildings: topBuildings.rows,
      top_technicians: topTechnicians.rows,
      recent_interventions: recent.rows,
      overdue_interventions: overdue.rows,
      generated_at: new Date().toISOString(),
    };
  }

  async maintenanceRequests() {
    const { rows } = await this.db.query(
      `SELECT mr.*, b.name AS building_name, u.number AS unit_number,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name,
              CONCAT(e.first_name, ' ', e.last_name) AS assigned_employee_name,
              COALESCE(exp.total_expenses, 0)::FLOAT AS expenses_total,
              COALESCE(stock.total_stock_cost, 0)::FLOAT AS stock_cost_total,
              (COALESCE(exp.total_expenses, 0) + COALESCE(stock.total_stock_cost, 0))::FLOAT AS total_cost,
              CASE WHEN mr.due_date IS NOT NULL AND mr.status NOT IN ('RESOLVED', 'VALIDATED', 'CLOSED', 'CANCELLED') AND mr.due_date < NOW() THEN TRUE ELSE FALSE END AS is_overdue,
              CASE WHEN mr.resolved_at IS NOT NULL THEN EXTRACT(EPOCH FROM (mr.resolved_at - mr.reported_at)) / 3600 ELSE NULL END AS resolution_hours
       FROM maintenance_requests mr
       LEFT JOIN buildings b ON b.id = mr.building_id
       LEFT JOIN units u ON u.id = mr.unit_id
       LEFT JOIN tenants t ON t.id = mr.tenant_id
       LEFT JOIN employees e ON e.id = mr.assigned_employee_id
       LEFT JOIN (
         SELECT maintenance_request_id, SUM(amount) AS total_expenses
         FROM maintenance_expenses
         WHERE organization_id = $1 AND deleted_at IS NULL AND status <> 'REJECTED'
         GROUP BY maintenance_request_id
       ) exp ON exp.maintenance_request_id = mr.id
       LEFT JOIN (
         SELECT maintenance_request_id, SUM(quantity * unit_price) AS total_stock_cost
         FROM stock_movements
         WHERE organization_id = $1 AND deleted_at IS NULL AND maintenance_request_id IS NOT NULL
         GROUP BY maintenance_request_id
       ) stock ON stock.maintenance_request_id = mr.id
       WHERE mr.organization_id = $1 AND mr.deleted_at IS NULL
       ORDER BY mr.reported_at DESC, mr.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async maintenanceRequestDetail(id: number) {
    const request = await this.db.query(
      `SELECT mr.*, b.name AS building_name, u.number AS unit_number,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name,
              CONCAT(e.first_name, ' ', e.last_name) AS assigned_employee_name,
              COALESCE(exp.total_expenses, 0)::FLOAT AS expenses_total,
              COALESCE(stock.total_stock_cost, 0)::FLOAT AS stock_cost_total,
              (COALESCE(exp.total_expenses, 0) + COALESCE(stock.total_stock_cost, 0))::FLOAT AS total_cost
       FROM maintenance_requests mr
       LEFT JOIN buildings b ON b.id = mr.building_id
       LEFT JOIN units u ON u.id = mr.unit_id
       LEFT JOIN tenants t ON t.id = mr.tenant_id
       LEFT JOIN employees e ON e.id = mr.assigned_employee_id
       LEFT JOIN (
         SELECT maintenance_request_id, SUM(amount) AS total_expenses
         FROM maintenance_expenses
         WHERE organization_id = $2 AND deleted_at IS NULL AND status <> 'REJECTED'
         GROUP BY maintenance_request_id
       ) exp ON exp.maintenance_request_id = mr.id
       LEFT JOIN (
         SELECT maintenance_request_id, SUM(quantity * unit_price) AS total_stock_cost
         FROM stock_movements
         WHERE organization_id = $2 AND deleted_at IS NULL AND maintenance_request_id IS NOT NULL
         GROUP BY maintenance_request_id
       ) stock ON stock.maintenance_request_id = mr.id
       WHERE mr.id = $1 AND mr.organization_id = $2 AND mr.deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const row = requireRow(request.rows[0], 'Maintenance request');
    const [assignments, timeline, documents, expenses, stock, communications] = await Promise.all([
      this.db.query(
        `SELECT ma.*, CONCAT(e.first_name, ' ', e.last_name) AS employee_name
         FROM maintenance_assignments ma
         LEFT JOIN employees e ON e.id = ma.employee_id
         WHERE ma.maintenance_request_id = $1 AND ma.organization_id = $2 AND ma.deleted_at IS NULL
         ORDER BY ma.assigned_at DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT * FROM maintenance_timeline
         WHERE maintenance_request_id = $1 AND organization_id = $2 AND deleted_at IS NULL
         ORDER BY created_at, id`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT * FROM maintenance_documents
         WHERE maintenance_request_id = $1 AND organization_id = $2 AND deleted_at IS NULL
         ORDER BY uploaded_at DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT * FROM maintenance_expenses
         WHERE maintenance_request_id = $1 AND organization_id = $2 AND deleted_at IS NULL
         ORDER BY expense_date DESC, id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT sm.*, si.name AS item_name
         FROM stock_movements sm
         JOIN stock_items si ON si.id = sm.stock_item_id
         WHERE sm.maintenance_request_id = $1 AND sm.organization_id = $2 AND sm.deleted_at IS NULL
         ORDER BY sm.movement_date DESC, sm.id DESC`,
        [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT channel, recipient, message, status, sent_at, created_by
         FROM (
           SELECT 'EMAIL'::TEXT AS channel, recipient, message, status, sent_at, created_by
           FROM email_logs
           WHERE related_entity_type = 'maintenance_request' AND related_entity_id = $1 AND organization_id = $2
           UNION ALL
           SELECT 'SMS'::TEXT AS channel, recipient, message, status, sent_at, created_by
           FROM sms_logs
           WHERE related_entity_type = 'maintenance_request' AND related_entity_id = $1 AND organization_id = $2
           UNION ALL
           SELECT 'WHATSAPP'::TEXT AS channel, recipient, message, status, sent_at, created_by
           FROM whatsapp_logs
           WHERE related_entity_type = 'maintenance_request' AND related_entity_id = $1 AND organization_id = $2
         ) comms
         ORDER BY sent_at DESC NULLS LAST`,
        [id, this.context.organizationId()],
      ),
    ]);
    return { ...row, assignments: assignments.rows, timeline: timeline.rows, documents: documents.rows, expenses: expenses.rows, stock_movements: stock.rows, communications: communications.rows };
  }

  async createMaintenanceRequest(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const validated = await this.validateMaintenanceRequestPayload(client, body);
      const sequence = await client.query(`SELECT COALESCE(MAX(NULLIF(SUBSTRING(request_number FROM '([0-9]+)$'), '')::INT), 0) + 1 AS value FROM maintenance_requests WHERE organization_id = $1 AND request_number LIKE 'M-%'`, [
        this.context.organizationId(),
      ]);
      const requestNumber = body.request_number ?? `M-${String(sequence.rows[0].value).padStart(4, '0')}`;
      const { rows } = await client.query(
        `INSERT INTO maintenance_requests
         (request_number, title, description, category, priority, status, building_id, unit_id, lease_id, tenant_id,
          reported_by_name, reported_at, due_date, attachment_file_name, attachment_file_url, internal_notes, created_by, organization_id)
         VALUES ($1, $2, $3, $4, $5, 'NEW', $6, $7, $8, $9, $10, COALESCE($11::TIMESTAMP, NOW()), $12, $13, $14, $15, $16, $17)
         RETURNING *`,
        [
          requestNumber,
          validated.title,
          validated.description,
          validated.category,
          validated.priority,
          validated.buildingId,
          validated.unitId,
          validated.leaseId,
          validated.tenantId,
          body.reported_by_name ?? null,
          validated.reportedAt,
          validated.dueDate,
          body.attachment_file_name ?? null,
          body.attachment_file_url ?? null,
          body.internal_notes ?? null,
          this.context.userId() ?? 1,
          this.context.organizationId(),
        ],
      );
      if (validated.estimatedCost > 0) {
        await client.query(
          `UPDATE maintenance_requests SET estimated_cost = $3 WHERE id = $1 AND organization_id = $2`,
          [rows[0].id, this.context.organizationId(), validated.estimatedCost],
        );
        rows[0].estimated_cost = validated.estimatedCost;
      }
      await this.addMaintenanceTimeline(client, rows[0].id, 'REPORT', 'Signalement', body.description ? String(body.description) : 'Signalement créé');
      return rows[0];
    });
  }

  async updateMaintenanceRequest(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const current = await client.query(
        `SELECT * FROM maintenance_requests WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const existing = requireRow(current.rows[0], 'Maintenance request');
      const validated = await this.validateMaintenanceRequestPayload(client, body, existing);
      const { rows } = await client.query(
        `UPDATE maintenance_requests
         SET title = $3,
             description = $4,
             category = $5,
             priority = $6,
             building_id = $7,
             unit_id = $8,
             lease_id = $9,
             tenant_id = $10,
             reported_by_name = $11,
             reported_at = $12,
             due_date = $13,
             attachment_file_name = $14,
             attachment_file_url = $15,
             internal_notes = $16,
             estimated_cost = $17,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
         RETURNING *`,
        [
          id,
          this.context.organizationId(),
          validated.title,
          validated.description,
          validated.category,
          validated.priority,
          validated.buildingId,
          validated.unitId,
          validated.leaseId,
          validated.tenantId,
          body.reported_by_name ?? existing.reported_by_name ?? null,
          validated.reportedAt,
          validated.dueDate,
          body.attachment_file_name ?? existing.attachment_file_name ?? null,
          body.attachment_file_url ?? existing.attachment_file_url ?? null,
          body.internal_notes ?? existing.internal_notes ?? null,
          validated.estimatedCost,
        ],
      );
      await this.addMaintenanceTimeline(client, id, 'UPDATE', 'Modification', 'Demande mise à jour');
      return requireRow(rows[0], 'Maintenance request');
    });
  }

  async diagnoseMaintenanceRequest(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await this.assertMaintenanceStatus(client, id, ['NEW', 'DIAGNOSIS']);
      const validated = await this.validateMaintenanceDiagnosisPayload(client, body);
      const nextStatus = body.workflow_required ? 'WAITING_APPROVAL' : 'DIAGNOSIS';
      const { rows } = await client.query(
        `UPDATE maintenance_requests
         SET status = $9,
             diagnostic = $3,
             cause = $4,
             proposed_solution = $5,
             estimated_cost = $6,
             estimated_hours = $7,
             recommended_technician = $8,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
         RETURNING *`,
        [
          id,
          this.context.organizationId(),
          body.diagnostic ?? null,
          body.cause ?? null,
          body.proposed_solution ?? null,
          validated.estimatedCost,
          validated.estimatedHours,
          validated.recommendedTechnician,
          nextStatus,
        ],
      );
      if (body.workflow_required) {
        const workflow = await this.createWorkflowInstanceInTransaction(client, {
          type: 'MAINTENANCE_APPROVAL',
          entity_type: 'maintenance_requests',
          entity_id: id,
          title: `Approbation maintenance ${rows[0].request_number}`,
          comment: body.diagnostic ?? null,
        });
        await client.query('UPDATE maintenance_requests SET workflow_instance_id = $2 WHERE id = $1', [id, workflow.id]);
        rows[0].workflow_instance_id = workflow.id;
      }
      await this.addMaintenanceTimeline(client, id, 'DIAGNOSIS', 'Diagnostic', body.diagnostic ? String(body.diagnostic) : 'Diagnostic enregistré');
      return requireRow(rows[0], 'Maintenance request');
    });
  }

  async requestMaintenanceApproval(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await this.assertMaintenanceStatus(client, id, ['DIAGNOSIS']);
      const current = await client.query(
        `SELECT request_number, workflow_instance_id FROM maintenance_requests
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const request = requireRow(current.rows[0], 'Maintenance request');
      let workflowInstanceId = request.workflow_instance_id;
      if (!workflowInstanceId && body.workflow_required === true) {
        const workflow = await this.createWorkflowInstanceInTransaction(client, {
          type: 'MAINTENANCE_APPROVAL',
          entity_type: 'maintenance_requests',
          entity_id: id,
          title: `Approbation maintenance ${request.request_number}`,
          comment: body.comment ?? null,
        });
        workflowInstanceId = workflow.id;
      }
      const { rows } = await client.query(
        `UPDATE maintenance_requests
         SET status = 'WAITING_APPROVAL', workflow_instance_id = $3, updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
        [id, this.context.organizationId(), workflowInstanceId ?? null],
      );
      await this.addMaintenanceTimeline(client, id, 'WAITING_APPROVAL', 'Demande approbation', String(body.comment ?? 'Demande transmise pour approbation'));
      return rows[0];
    });
  }

  async transitionMaintenanceRequest(id: number, status: string, title: string, details: string) {
    const allowedPrevious: Record<string, string[]> = {
      APPROVED: ['WAITING_APPROVAL'],
      DIAGNOSIS: ['WAITING_APPROVAL'],
      ON_HOLD: ['IN_PROGRESS'],
      IN_PROGRESS: ['ON_HOLD', 'RESOLVED'],
      CANCELLED: ['NEW', 'DIAGNOSIS', 'ON_HOLD'],
    };
    if (!allowedPrevious[status]) throw new BadRequestException('Transition maintenance non prise en charge');
    if (status === 'APPROVED') {
      const wf = await this.db.query('SELECT workflow_instance_id FROM maintenance_requests WHERE id = $1 AND organization_id = $2', [id, this.context.organizationId()]);
      await this.db.transaction((client) => this.ensureWorkflowApproved(client, wf.rows[0]?.workflow_instance_id));
    }
    return this.db.transaction(async (client) => {
      await this.assertMaintenanceStatus(client, id, allowedPrevious[status]);
      const { rows } = await client.query(
        `UPDATE maintenance_requests SET status = $3, updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
        [id, this.context.organizationId(), status],
      );
      await this.addMaintenanceTimeline(client, id, status, title, details);
      return requireRow(rows[0], 'Maintenance request');
    });
  }

  async assignMaintenanceRequest(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await this.assertMaintenanceStatus(client, id, ['NEW', 'DIAGNOSIS', 'APPROVED', 'ASSIGNED']);
      const validated = await this.validateMaintenanceAssignmentPayload(client, body);
      const { rows } = await client.query(
        `UPDATE maintenance_requests
         SET status = 'ASSIGNED', assigned_employee_id = $3, external_provider = $4, updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
        [id, this.context.organizationId(), validated.employeeId, validated.externalProvider],
      );
      const request = requireRow(rows[0], 'Maintenance request');
      await client.query(
        `INSERT INTO maintenance_assignments
         (maintenance_request_id, employee_id, external_provider, assigned_by, notes, planned_date, planned_time, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, validated.employeeId, validated.externalProvider, this.context.userId() ?? 1, validated.notes, validated.plannedDate, validated.plannedTime, this.context.organizationId()],
      );
      await this.createMaintenanceAssignmentCommunications(client, request, { ...body, employee_id: validated.employeeId, planned_date: validated.plannedDate, planned_time: validated.plannedTime, notes: validated.notes });
      await this.addMaintenanceTimeline(client, id, 'ASSIGNMENT', 'Assignation', validated.notes ? String(validated.notes) : 'Intervention affectée');
      return request;
    });
  }

  async startMaintenanceRequest(id: number, body: Record<string, unknown>) {
    await this.db.transaction((client) => this.assertMaintenanceStatus(client, id, ['ASSIGNED']));
    const { rows } = await this.db.query(
      `UPDATE maintenance_requests
       SET status = 'IN_PROGRESS', started_at = COALESCE(started_at, COALESCE($3::TIMESTAMP, NOW())), updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
      [id, this.context.organizationId(), body.started_at ?? null],
    );
    await this.db.transaction((client) => this.addMaintenanceTimeline(client, id, 'INTERVENTION', 'Intervention', body.comments ? String(body.comments) : 'Intervention démarrée'));
    return requireRow(rows[0], 'Maintenance request');
  }

  async resolveMaintenanceRequest(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await this.assertMaintenanceStatus(client, id, ['IN_PROGRESS']);
      const actualHours = this.normalizeMaintenanceNumeric(body.actual_hours ?? 0, 'actual_hours', true);
      const { rows } = await client.query(
        `UPDATE maintenance_requests
         SET status = 'RESOLVED',
             resolved_at = COALESCE($3::TIMESTAMP, NOW()),
             actual_hours = $4,
             resolution_comments = $5,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
        [id, this.context.organizationId(), body.resolved_at ?? null, actualHours, body.resolution_comments ?? body.comments ?? null],
      );
      await this.addMaintenanceTimeline(client, id, 'RESOLUTION', 'Résolution', body.resolution_comments ? String(body.resolution_comments) : 'Intervention résolue');
      await this.notifyMaintenanceResolution(client, id, 'RESOLVED', String(body.resolution_comments ?? body.comments ?? 'Intervention résolue'));
      return requireRow(rows[0], 'Maintenance request');
    });
  }

  async validateMaintenanceRequest(id: number, body: Record<string, unknown>) {
    await this.db.transaction((client) => this.assertMaintenanceStatus(client, id, ['RESOLVED']));
    const { rows } = await this.db.query(
      `UPDATE maintenance_requests
       SET status = 'VALIDATED', validated_by = $3, validated_at = NOW(), final_validation_comments = $4,
           technician_signature_name = COALESCE($5, technician_signature_name),
           technician_signed_at = CASE WHEN $5 IS NOT NULL THEN NOW() ELSE technician_signed_at END,
           client_signature_name = COALESCE($6, client_signature_name),
           client_signed_at = CASE WHEN $6 IS NOT NULL THEN NOW() ELSE client_signed_at END,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
      [id, this.context.organizationId(), this.context.userId() ?? 1, body.comments ?? null, body.technician_signature_name ?? null, body.client_signature_name ?? null],
    );
    await this.db.transaction((client) => this.addMaintenanceTimeline(client, id, 'VALIDATION', 'Validation finale', body.comments ? String(body.comments) : 'Résolution validée'));
    return requireRow(rows[0], 'Maintenance request');
  }

  async closeMaintenanceRequest(id: number) {
    return this.db.transaction(async (client) => {
      await this.assertMaintenanceStatus(client, id, ['VALIDATED']);
      const { rows } = await client.query(
        `UPDATE maintenance_requests
         SET status = 'CLOSED', closed_by = $3, closed_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING *`,
        [id, this.context.organizationId(), this.context.userId() ?? 1],
      );
      await this.addMaintenanceTimeline(client, id, 'CLOSURE', 'Clôture', 'Demande clôturée');
      await this.notifyMaintenanceResolution(client, id, 'CLOSED', 'Intervention clôturée');
      return requireRow(rows[0], 'Maintenance request');
    });
  }

  async createMaintenanceExpense(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await this.assertMaintenanceStatus(client, id, ['IN_PROGRESS']);
      const validatedLines = this.validateMaintenanceExpensePayload(body);
      const created: Record<string, unknown>[] = [];
      for (const { line, amount, category, expenseDate } of validatedLines) {
        let cashMovementId = null;
        const status = String(line.status ?? body.status ?? 'APPROVED');
        if (status !== 'REJECTED') {
          const movement = await this.createCashMovementInTransaction(client, {
            type: 'OUT',
            category: 'MAINTENANCE_EXPENSE',
            amount,
            movement_date: expenseDate,
            description: line.description ?? line.label ?? body.description ?? 'Dépense maintenance',
            reference: line.reference ?? body.reference ?? `MNT-EXP-${id}`,
            supplier: line.supplier ?? body.supplier ?? null,
            attachment_file_name: line.attachment_file_name ?? body.attachment_file_name ?? null,
            attachment_file_url: line.attachment_file_url ?? body.attachment_file_url ?? null,
            label: line.label ?? line.description ?? body.description ?? 'Dépense maintenance',
          });
          cashMovementId = movement.id;
        }
        const { rows } = await client.query(
          `INSERT INTO maintenance_expenses
           (maintenance_request_id, amount, expense_date, category, description, status, cash_movement_id,
            supplier, payment_method, reference, attachment_file_name, attachment_file_url, observation,
            created_by, organization_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
          [
            id,
            amount,
            expenseDate,
            category,
            line.description ?? line.label ?? body.description ?? null,
            status,
            cashMovementId,
            line.supplier ?? body.supplier ?? null,
            line.payment_method ?? body.payment_method ?? null,
            line.reference ?? body.reference ?? null,
            line.attachment_file_name ?? body.attachment_file_name ?? null,
            line.attachment_file_url ?? body.attachment_file_url ?? null,
            line.observation ?? line.notes ?? body.observation ?? body.notes ?? null,
            this.context.userId() ?? 1,
            this.context.organizationId(),
          ],
        );
        created.push(rows[0]);
      }
      await this.addMaintenanceTimeline(client, id, 'EXPENSE', 'Dépense', this.maintenanceExpenseTimelineDetails(created.length));
      return created.length === 1 ? created[0] : { lines: created, total_amount: created.reduce((sum, row) => sum + Number((row as Record<string, unknown>).amount ?? 0), 0) };
    });
  }

  async createMaintenanceDocument(id: number, body: Record<string, unknown>) {
    const validated = await this.db.transaction((client) => this.validateMaintenanceDocumentPayload(client, id, body));
    const { rows } = await this.db.query(
      `INSERT INTO maintenance_documents (maintenance_request_id, document_type, file_name, file_url, uploaded_by, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [id, validated.documentType, validated.fileName, validated.fileUrl, this.context.userId() ?? 1, this.context.organizationId()],
    );
    await this.db.transaction((client) => this.addMaintenanceTimeline(client, id, 'DOCUMENT', 'Document', validated.fileName || 'Document ajouté'));
    return rows[0];
  }

  async createStockMovement(body: Record<string, unknown>) {
    return this.db.transaction((client) => this.createStockMovementInTransaction(client, body));
  }

  async stockMovements() {
    const { rows } = await this.db.query(`
      SELECT sm.*, si.code AS item_code, si.name AS item_name, si.category, si.unit, si.store,
             sd.document_number, sd.document_type, sd.reason AS document_reason,
             sp.purchase_number, spr.receipt_number,
             CONCAT(u.first_name, ' ', u.last_name) AS user_name
      FROM stock_movements sm
      JOIN stock_items si ON si.id = sm.stock_item_id
      LEFT JOIN stock_documents sd ON sd.id = sm.stock_document_id AND sd.organization_id = sm.organization_id
      LEFT JOIN stock_purchases sp ON sp.id = sm.stock_purchase_id AND sp.organization_id = sm.organization_id
      LEFT JOIN stock_purchase_receipts spr ON spr.id = sm.stock_purchase_receipt_id AND spr.organization_id = sm.organization_id
      LEFT JOIN app_users u ON u.id = sm.created_by
      WHERE sm.organization_id = $1 AND sm.deleted_at IS NULL
      ORDER BY sm.movement_date DESC, sm.id DESC
    `, [this.context.organizationId()]);
    return rows;
  }

  async stockInventories() {
    const { rows } = await this.db.query(`
      SELECT ic.*,
             COUNT(icl.id)::INT AS line_count,
             COUNT(icl.id) FILTER (WHERE icl.physical_quantity IS NOT NULL)::INT AS counted_lines,
             COALESCE(SUM(CASE WHEN icl.difference_quantity > 0 THEN icl.difference_quantity ELSE 0 END), 0)::FLOAT AS positive_difference,
             COALESCE(SUM(CASE WHEN icl.difference_quantity < 0 THEN ABS(icl.difference_quantity) ELSE 0 END), 0)::FLOAT AS negative_difference,
             COALESCE(SUM(icl.difference_cost), 0)::FLOAT AS difference_value
      FROM inventory_counts ic
      LEFT JOIN inventory_count_lines icl ON icl.inventory_count_id = ic.id AND icl.deleted_at IS NULL
      WHERE ic.organization_id = $1 AND ic.deleted_at IS NULL
      GROUP BY ic.id
      ORDER BY ic.count_date DESC, ic.id DESC
    `, [this.context.organizationId()]);
    return rows;
  }

  async stockMovementDetail(id: number) {
    const movement = await this.db.query(
      `SELECT sm.*, si.code AS item_code, si.name AS item_name, si.category, si.unit,
              COALESCE(sd.store, si.store) AS store, sd.document_number, sd.document_type,
              sd.supplier, sd.supplier_reference, sd.reference AS document_reference,
              sd.reason AS document_reason, sd.observations AS document_observations,
              sp.purchase_number, spr.receipt_number,
              COALESCE(sd.attachment_file_name, sm.attachment_file_name) AS attachment_file_name,
              sd.attachment_file_url, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM stock_movements sm
       JOIN stock_items si ON si.id = sm.stock_item_id
       LEFT JOIN stock_documents sd ON sd.id = sm.stock_document_id AND sd.organization_id = sm.organization_id
       LEFT JOIN stock_purchases sp ON sp.id = sm.stock_purchase_id AND sp.organization_id = sm.organization_id
       LEFT JOIN stock_purchase_receipts spr ON spr.id = sm.stock_purchase_receipt_id AND spr.organization_id = sm.organization_id
       LEFT JOIN app_users u ON u.id = sm.created_by
       WHERE sm.id = $1 AND sm.organization_id = $2 AND sm.deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const history = await this.db.query(
      `SELECT smh.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM stock_movement_history smh
       LEFT JOIN app_users u ON u.id = smh.performed_by
       WHERE smh.stock_movement_id = $1 AND smh.organization_id = $2
       ORDER BY smh.created_at DESC, smh.id DESC`,
      [id, this.context.organizationId()],
    );
    return { ...requireRow(movement.rows[0], 'Stock movement'), history: history.rows };
  }

  async stockInventoryDetail(id: number) {
    const inventory = await this.db.query(
      `SELECT ic.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM inventory_counts ic
       LEFT JOIN app_users u ON u.id = ic.created_by
       WHERE ic.id = $1 AND ic.organization_id = $2 AND ic.deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const lines = await this.db.query(
      `SELECT icl.*, si.code AS item_code, si.name AS item_name, si.unit
       FROM inventory_count_lines icl
       JOIN stock_items si ON si.id = icl.stock_item_id
       WHERE icl.inventory_count_id = $1 AND icl.organization_id = $2 AND icl.deleted_at IS NULL
       ORDER BY si.name`,
      [id, this.context.organizationId()],
    );
    const countedLines = lines.rows.filter((line) => line.physical_quantity !== null && line.physical_quantity !== undefined).length;
    return {
      ...requireRow(inventory.rows[0], 'Inventory'),
      counted_lines: countedLines,
      uncounted_lines: Math.max(lines.rows.length - countedLines, 0),
      lines: lines.rows,
    };
  }

  async createStockInventory(body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const sequence = await client.query(`SELECT COALESCE(MAX(id), 0) + 1 AS value FROM inventory_counts WHERE organization_id = $1`, [
        this.context.organizationId(),
      ]);
      const inventoryNumber = body.inventory_number ?? `INV-STK-${String(sequence.rows[0].value).padStart(5, '0')}`;
      const inventory = await client.query(
        `INSERT INTO inventory_counts (inventory_number, count_date, status, notes, created_by, organization_id)
         VALUES ($1, $2, 'DRAFT', $3, $4, $5) RETURNING *`,
        [inventoryNumber, body.count_date ?? new Date().toISOString().slice(0, 10), body.notes ?? null, this.context.userId() ?? 1, this.context.organizationId()],
      );
      const suppliedLines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
      const activeItems = suppliedLines.length ? { rows: suppliedLines } : await client.query(
        `SELECT id AS stock_item_id, current_quantity AS theoretical_quantity,
                average_purchase_price AS unit_cost
         FROM stock_items
         WHERE organization_id = $1 AND deleted_at IS NULL AND status = 'ACTIVE'
         ORDER BY name`,
        [this.context.organizationId()],
      );
      const lines = activeItems.rows;
      for (const line of lines) {
        const item = await client.query(
          `SELECT current_quantity, average_purchase_price, purchase_price
           FROM stock_items WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
          [line.stock_item_id, this.context.organizationId()],
        );
        const theoretical = Number(line.theoretical_quantity ?? item.rows[0]?.current_quantity ?? 0);
        const hasPhysical = line.physical_quantity !== undefined && line.physical_quantity !== null && String(line.physical_quantity) !== '';
        const physical = hasPhysical ? Number(line.physical_quantity) : null;
        const unitCost = Number(line.unit_cost ?? item.rows[0]?.average_purchase_price ?? item.rows[0]?.purchase_price ?? 0);
        const difference = physical === null ? null : physical - theoretical;
        await client.query(
          `INSERT INTO inventory_count_lines
           (inventory_count_id, stock_item_id, theoretical_quantity, physical_quantity, difference_quantity,
            unit_cost, difference_cost, notes, organization_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [inventory.rows[0].id, line.stock_item_id, theoretical, physical, difference, unitCost,
            difference === null ? null : difference * unitCost, line.notes ?? null, this.context.organizationId()],
        );
      }
      return { ...inventory.rows[0], line_count: lines.length };
    });
  }

  async updateStockInventory(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const inventory = await client.query(
        `SELECT * FROM inventory_counts WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [id, this.context.organizationId()],
      );
      const row = requireRow(inventory.rows[0], 'Inventory');
      if (row.status === 'VALIDATED' || row.status === 'CANCELLED') {
        throw new BadRequestException('Cet inventaire est verrouillé');
      }
      const lines = Array.isArray(body.lines) ? body.lines as Array<Record<string, unknown>> : [];
      let counted = 0;
      for (const line of lines) {
        const hasPhysical = line.physical_quantity !== undefined && line.physical_quantity !== null && String(line.physical_quantity) !== '';
        const physical = hasPhysical ? Number(line.physical_quantity) : null;
        if (physical !== null) counted += 1;
        const updated = await client.query(
          `UPDATE inventory_count_lines
           SET physical_quantity = $3,
               difference_quantity = CASE WHEN $3::NUMERIC IS NULL THEN NULL ELSE $3 - theoretical_quantity END,
               difference_cost = CASE WHEN $3::NUMERIC IS NULL THEN NULL ELSE ($3 - theoretical_quantity) * unit_cost END,
               notes = COALESCE($4, notes)
           WHERE id = $1 AND inventory_count_id = $2 AND organization_id = $5 AND deleted_at IS NULL
           RETURNING id`,
          [line.id, id, physical, line.notes ?? null, this.context.organizationId()],
        );
        requireRow(updated.rows[0], 'Inventory line');
      }
      await client.query(
        `UPDATE inventory_counts SET status = $3, updated_at = NOW()
         WHERE id = $1 AND organization_id = $2`,
        [id, this.context.organizationId(), counted > 0 ? 'IN_PROGRESS' : 'DRAFT'],
      );
      return { ...row, status: counted > 0 ? 'IN_PROGRESS' : 'DRAFT' };
    });
  }

  async validateStockInventory(id: number) {
    return this.db.transaction(async (client) => {
      const inventory = await client.query(
        `SELECT * FROM inventory_counts WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const inventoryRow = requireRow(inventory.rows[0], 'Inventory');
      if (inventoryRow.status === 'VALIDATED') throw new BadRequestException('Inventaire déjà validé');
      const lines = await client.query(
        `SELECT * FROM inventory_count_lines WHERE inventory_count_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      if (lines.rows.some((line) => line.physical_quantity === null || line.physical_quantity === undefined)) {
        throw new BadRequestException('Tous les articles doivent avoir un stock physique saisi avant validation.');
      }
      for (const line of lines.rows) {
        const difference = Number(line.difference_quantity);
        if (difference === 0) continue;
        await this.createStockMovementInTransaction(client, {
          stock_item_id: line.stock_item_id,
          type: difference > 0 ? 'INVENTORY_GAIN' : 'INVENTORY_LOSS',
          quantity: Math.abs(difference),
          movement_date: inventoryRow.count_date,
          source: 'INVENTORY',
          reference: inventoryRow.inventory_number,
          notes: line.notes ?? 'Ajustement inventaire',
          inventory_count_id: id,
        });
      }
      const { rows } = await client.query(
        `UPDATE inventory_counts
         SET status = 'VALIDATED', validated_by = $3, validated_at = NOW()
         WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [id, this.context.organizationId(), this.context.userId() ?? 1],
      );
      return rows[0];
    });
  }

  async stockAlerts() {
    const { rows } = await this.db.query(
      `SELECT sa.*, si.code AS item_code, si.name AS item_name, si.unit
       FROM stock_alerts sa
       JOIN stock_items si ON si.id = sa.stock_item_id
       WHERE sa.organization_id = $1 AND sa.deleted_at IS NULL
       ORDER BY sa.created_at DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  private async leaseRowsByScope(scope: 'active' | 'trash' | 'archive') {
    const visibilityClause =
      scope === 'trash'
        ? 'l.deleted_at IS NOT NULL AND l.archived_at IS NULL'
        : scope === 'archive'
          ? 'l.archived_at IS NOT NULL'
          : 'l.deleted_at IS NULL AND l.archived_at IS NULL';
    const hasLeaseGuarantees = await this.tableExists('lease_guarantees');
    const guaranteeJoin = hasLeaseGuarantees
      ? 'LEFT JOIN lease_guarantees g ON g.lease_id = l.id AND g.organization_id = l.organization_id AND g.deleted_at IS NULL'
      : '';
    const guaranteeAmountExpr = hasLeaseGuarantees ? 'COALESCE(g.amount, l.rental_guarantee_amount, 0)::FLOAT' : 'COALESCE(l.rental_guarantee_amount, 0)::FLOAT';
    const guaranteePaidExpr = hasLeaseGuarantees ? 'COALESCE(g.paid_amount, l.rental_guarantee_paid, 0)::FLOAT' : 'COALESCE(l.rental_guarantee_paid, 0)::FLOAT';
    const guaranteeStatusExpr = hasLeaseGuarantees ? 'COALESCE(g.status, l.rental_guarantee_status)' : 'l.rental_guarantee_status';
    const { rows } = await this.db.query(
      `
        SELECT l.*,
               CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                    ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
               END AS tenant_name,
               u.number AS unit_number,
               b.name AS building_name,
               latest_contract.id AS latest_contract_id,
               latest_contract.status AS latest_contract_status,
               ${guaranteeAmountExpr} AS guarantee_amount,
               ${guaranteePaidExpr} AS guarantee_paid,
               ${guaranteeStatusExpr} AS guarantee_status,
               COALESCE(
                 latest_contract.signed_contract_file_name,
                 latest_contract.docx_file_name,
                 latest_contract.pdf_file_name,
                 l.signed_contract_file_name,
                 l.generated_contract_file_name,
                 l.contract_file_name
               ) AS contract_file_name,
               COALESCE(
                 latest_contract.signed_contract_file_url,
                 latest_contract.docx_file_url,
                 latest_contract.pdf_file_url,
                 l.signed_contract_url,
                 l.generated_contract_url,
                 l.contract_file_url
               ) AS contract_file_url,
               deleted_user.email AS deleted_by_name,
               archived_user.email AS archived_by_name
        FROM leases l
        JOIN tenants t ON t.id = l.tenant_id
        JOIN units u ON u.id = l.unit_id
        JOIN buildings b ON b.id = u.building_id
        ${guaranteeJoin}
        LEFT JOIN app_users deleted_user ON deleted_user.id = l.deleted_by
        LEFT JOIN app_users archived_user ON archived_user.id = l.archived_by
        LEFT JOIN LATERAL (
          SELECT cg.id, cg.status, cg.docx_file_name, cg.docx_file_url, cg.pdf_file_name, cg.pdf_file_url, cg.signed_contract_file_name, cg.signed_contract_file_url
          FROM lease_contract_generations cg
          WHERE cg.lease_id = l.id
            AND cg.organization_id = l.organization_id
            AND cg.deleted_at IS NULL
          ORDER BY cg.generated_at DESC, cg.id DESC
          LIMIT 1
        ) latest_contract ON TRUE
        WHERE l.organization_id = $1
          AND ${visibilityClause}
        ORDER BY COALESCE(l.deleted_at, l.archived_at, l.start_date) DESC, l.id DESC
      `,
      [this.context.organizationId()],
    );
    return rows;
  }

  async leases() {
    return this.leaseRowsByScope('active');
  }

  async trashedLeases() {
    return this.leaseRowsByScope('trash');
  }

  async archivedLeases() {
    return this.leaseRowsByScope('archive');
  }

  async leaseDetail(id: number, scope: 'trash' | 'archive' | 'any' | 'active' = 'active') {
    const visibilityClause =
      scope === 'trash'
        ? 'l.deleted_at IS NOT NULL AND l.archived_at IS NULL'
        : scope === 'archive'
          ? 'l.archived_at IS NOT NULL'
          : scope === 'any'
            ? '(l.deleted_at IS NULL OR l.deleted_at IS NOT NULL OR l.archived_at IS NOT NULL)'
            : 'l.deleted_at IS NULL AND l.archived_at IS NULL';
    const tenantOptionalColumns = await this.optionalColumnSelects('tenants', [
      'post_name',
      'civility',
      'legal_form',
      'rccm',
      'national_id_number',
      'tax_number',
      'address',
      'commune',
      'city',
      'country',
      'id_document_type',
      'id_number',
      'legal_representative_name',
      'legal_representative_civility',
      'legal_representative_role',
      'representative_post_name',
      'representative_first_name',
    ], 't');
    const unitOptionalColumns = await this.optionalColumnSelects('units', [
      'surface_area',
      'bedrooms_count',
      'parking_spaces_count',
      'has_parking',
      'is_furnished',
      'usage_type',
      'is_building_wide',
    ], 'u');
    const tenantPostNameExpr = await this.optionalColumnExpression('tenants', 'post_name', 't');
    const tenantAddressExpr = await this.optionalColumnExpression('tenants', 'address', 't');
    const tenantCommuneExpr = await this.optionalColumnExpression('tenants', 'commune', 't');
    const tenantCityExpr = await this.optionalColumnExpression('tenants', 'city', 't');
    const tenantCountryExpr = await this.optionalColumnExpression('tenants', 'country', 't');
    const buildingCommuneExpr = await this.optionalColumnExpression('buildings', 'commune', 'b');
    const buildingCityExpr = await this.optionalColumnExpression('buildings', 'city', 'b');
    const buildingNeighborhoodExpr = await this.optionalColumnExpression('buildings', 'neighborhood', 'b');
    const lease = await this.db.query(
      `SELECT l.*,
               CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                    ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(${tenantPostNameExpr}, '')))
               END AS tenant_name,
               t.tenant_type,
               t.first_name, t.last_name, ${tenantOptionalColumns.post_name}, ${tenantOptionalColumns.civility}, t.company_name, ${tenantOptionalColumns.legal_form}, ${tenantOptionalColumns.rccm}, ${tenantOptionalColumns.national_id_number},
               ${tenantOptionalColumns.tax_number}, ${tenantAddressExpr} AS tenant_address, ${tenantCommuneExpr} AS tenant_commune, ${tenantCityExpr} AS tenant_city, ${tenantCountryExpr} AS tenant_country,
               ${tenantOptionalColumns.id_document_type}, ${tenantOptionalColumns.id_number}, ${tenantOptionalColumns.legal_representative_name}, ${tenantOptionalColumns.legal_representative_civility}, ${tenantOptionalColumns.legal_representative_role},
               ${tenantOptionalColumns.representative_post_name}, ${tenantOptionalColumns.representative_first_name},
               t.phone AS tenant_phone,
               t.email AS tenant_email,
               u.number AS unit_number, u.status AS unit_status, u.type AS unit_type, ${unitOptionalColumns.surface_area}, ${unitOptionalColumns.bedrooms_count},
               ${unitOptionalColumns.parking_spaces_count}, ${unitOptionalColumns.has_parking}, ${unitOptionalColumns.is_furnished}, ${unitOptionalColumns.usage_type}, ${unitOptionalColumns.is_building_wide},
               (SELECT COUNT(*)::INT
                FROM units physical_unit
                WHERE physical_unit.organization_id = l.organization_id
                  AND physical_unit.building_id = u.building_id
                  AND physical_unit.deleted_at IS NULL
                  AND physical_unit.is_building_wide = FALSE) AS building_unit_count,
               b.name AS building_name, b.address AS building_address, ${buildingCommuneExpr} AS building_commune,
               ${buildingCityExpr} AS building_city, ${buildingNeighborhoodExpr} AS building_neighborhood,
              deleted_user.email AS deleted_by_name,
              archived_user.email AS archived_by_name
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id
       JOIN units u ON u.id = l.unit_id
       JOIN buildings b ON b.id = u.building_id
       LEFT JOIN app_users deleted_user ON deleted_user.id = l.deleted_by
       LEFT JOIN app_users archived_user ON archived_user.id = l.archived_by
       WHERE l.id = $1 AND l.organization_id = $2 AND ${visibilityClause}`,
      [id, this.context.organizationId()],
    );
    const row = requireRow(lease.rows[0], 'Lease');
    const activeContractTemplateCode = this.resolveLeaseTemplateCodeForUsage(row.lease_usage ?? row.usage_type)
      ?? (row.contract_template_code ? String(row.contract_template_code).trim() : null);
    const activeContractTemplateVersion = activeContractTemplateCode
      ? await this.activeLeaseContractTemplateVersion(activeContractTemplateCode)
      : null;
    const guarantee = await this.leaseGuarantee(id, row as Record<string, unknown>);
    return {
      ...row,
      guarantee,
      guarantee_payments: await this.leaseGuaranteePayments(id),
      tenant_credit_summary: await this.leaseTenantCreditSummary(id),
      documents: await this.leaseDocuments(id),
      history: await this.unitOccupationHistory(lease.rows[0]?.unit_id ?? 0),
      latest_contract: await this.latestLeaseContract(id),
      active_contract_template_version: this.leasePdfV9Enabled() ? 9 : activeContractTemplateVersion,
    };
  }

  async createLease(body: Record<string, unknown>) {
    const lease = await this.db.transaction(async (client) => {
      const organizationId = this.context.organizationId();
      const leaseScope = String(body.lease_scope ?? 'UNIT').trim().toUpperCase();
      let normalizedBody = body;
      if (leaseScope === 'BUILDING') {
        const buildingId = Number(body.building_id ?? 0);
        if (!buildingId) throw new BadRequestException('Immeuble requis pour une location globale');
        const contractualUnitId = await this.ensureBuildingWideContractUnit(client, organizationId, buildingId);
        normalizedBody = { ...body, unit_id: contractualUnitId };
      } else if (leaseScope !== 'UNIT') {
        throw new BadRequestException('Type de location invalide');
      }
      const normalized = this.normalizeLeasePayload(normalizedBody, { forceInitialGuaranteeUnpaid: true });
      if (normalized.status === 'ACTIVE') {
        await this.ensureNoLeaseConflict(client, normalized.unitId, normalized.startDate, normalized.endDate);
      }
      const leaseNumber = await this.nextLeaseNumber(client, organizationId);
      const { rows } = await client.query(
       `INSERT INTO leases
         (tenant_id, unit_id, start_date, end_date, monthly_rent, monthly_syndic_amount, rental_guarantee_amount, rental_guarantee_paid,
          rental_guarantee_payment_date, rental_guarantee_status, contract_file_url, contract_file_name, status,
          maintenance_fee_amount, other_charges_amount, lease_total_amount, guarantee_months, notice_months,
          signature_place, signature_date, lease_usage, lease_activity_description, contract_template_code, organization_id, notes, contract_note, lease_number,
          billing_frequency_months)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)
         RETURNING *`,
        [
          normalized.tenantId,
          normalized.unitId,
          normalized.startDate,
          normalized.endDate,
          normalized.monthlyRent,
          normalized.monthlySyndicAmount,
          normalized.guaranteeAmount,
          normalized.guaranteePaid,
          normalized.guaranteePaymentDate,
          normalized.guaranteeStatus,
          normalized.contractFileUrl,
          normalized.contractFileName,
          normalized.status,
          normalized.maintenanceFeeAmount,
          normalized.otherChargesAmount,
          normalized.leaseTotalAmount,
          normalized.guaranteeMonths,
          normalized.noticeMonths,
          normalized.signaturePlace,
          normalized.signatureDate,
          normalized.leaseUsage,
          normalized.leaseActivityDescription,
          normalized.contractTemplateCode,
          organizationId,
          normalized.notes,
          normalized.contractNote,
          leaseNumber,
          normalized.billingFrequencyMonths,
        ],
      );
      await this.upsertLeaseGuarantee(client, rows[0].id, {
        amount: normalized.guaranteeAmount,
        paid_amount: normalized.guaranteePaid,
        payment_date: normalized.guaranteePaymentDate,
        status: normalized.guaranteeStatus,
      });
      if (normalized.contractFileName) {
        await client.query(
          `INSERT INTO lease_documents (lease_id, document_type, file_name, file_url, uploaded_by, organization_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [rows[0].id, 'CONTRACT', normalized.contractFileName, normalized.contractFileUrl, this.context.userId(), organizationId],
        );
      }
      if (rows[0].status === 'ACTIVE') await this.activateLeaseInTransaction(client, rows[0].id);
      return rows[0];
    });
    if (String(lease.status ?? '').toUpperCase() === 'ACTIVE') {
      await this.generateImmediateInitialRentInvoiceIfNeeded(Number(lease.id));
    }
    return lease;
  }

  async updateLease(id: number, body: Record<string, unknown>) {
    const current = await this.leaseDetail(id) as Record<string, unknown>;
    let shouldGenerateImmediateInitialRentInvoice = false;
    const lease = await this.db.transaction(async (client) => {
      const hasLeaseActivityDescriptionColumn = await this.tableHasColumn(client, 'leases', 'lease_activity_description');
      const currentUsage = this.normalizeLeaseUsageCode(current.lease_usage ?? current.usage_type);
      const currentActivityDescription = String(current.lease_activity_description ?? '').trim();
      const usageProvided = Object.prototype.hasOwnProperty.call(body, 'lease_usage');
      const activityProvided = Object.prototype.hasOwnProperty.call(body, 'lease_activity_description');
      const requestedUsage = usageProvided ? this.normalizeLeaseUsageCode(body.lease_usage) : currentUsage;
      const requestedActivityDescription = activityProvided ? String(body.lease_activity_description ?? '').trim() : currentActivityDescription;
      const requireBusinessActivity = (requestedUsage === 'COMMERCIAL' || requestedUsage === 'PROFESSIONAL')
        && (usageProvided || activityProvided || Boolean(currentActivityDescription));

      if (!hasLeaseActivityDescriptionColumn && (activityProvided || (usageProvided && (requestedUsage === 'COMMERCIAL' || requestedUsage === 'PROFESSIONAL')))) {
        throw new BadRequestException("La base doit d'abord appliquer la migration 20260715_lease_commercial_professional_templates.sql pour modifier l'activité du bail.");
      }

      const currentGuarantee = current.guarantee as Record<string, unknown> | undefined;
      const normalized = this.normalizeLeasePayload(
        {
          ...current,
          ...body,
          lease_usage: requestedUsage,
          lease_activity_description: requestedActivityDescription || null,
          rental_guarantee_paid: currentGuarantee?.paid_amount ?? current.rental_guarantee_paid ?? current.guarantee_paid ?? 0,
          guarantee_paid: currentGuarantee?.paid_amount ?? current.rental_guarantee_paid ?? current.guarantee_paid ?? 0,
          rental_guarantee_payment_date: currentGuarantee?.payment_date ?? current.rental_guarantee_payment_date ?? current.guarantee_payment_date ?? null,
          guarantee_payment_date: currentGuarantee?.payment_date ?? current.rental_guarantee_payment_date ?? current.guarantee_payment_date ?? null,
          rental_guarantee_status: currentGuarantee?.status ?? current.rental_guarantee_status ?? current.guarantee_status ?? 'NOT_PAID',
          guarantee_status: currentGuarantee?.status ?? current.rental_guarantee_status ?? current.guarantee_status ?? 'NOT_PAID',
        },
        { requireBusinessActivity },
      );
      shouldGenerateImmediateInitialRentInvoice = this.shouldGenerateImmediateInitialRentInvoiceAfterLeaseUpdate(current, normalized, body);
      if (normalized.status === 'ACTIVE') {
        await this.ensureNoLeaseConflict(client, normalized.unitId, normalized.startDate, normalized.endDate, id);
      }
      const updateColumns = [
        'tenant_id = $2',
        'unit_id = $3',
        'start_date = $4',
        'end_date = $5',
        'monthly_rent = $6',
        'monthly_syndic_amount = $7',
        'rental_guarantee_amount = $8',
        'rental_guarantee_paid = $9',
        'rental_guarantee_payment_date = $10',
        'rental_guarantee_status = $11',
        'contract_file_url = $12',
        'contract_file_name = $13',
        'status = $14',
        'maintenance_fee_amount = $15',
        'other_charges_amount = $16',
        'lease_total_amount = $17',
        'guarantee_months = $18',
        'notice_months = $19',
        'signature_place = $20',
        'signature_date = $21',
        'lease_usage = $22',
        'billing_frequency_months = $23',
      ];
      const values: unknown[] = [
        id,
        normalized.tenantId,
        normalized.unitId,
        normalized.startDate,
        normalized.endDate,
        normalized.monthlyRent,
        normalized.monthlySyndicAmount,
        normalized.guaranteeAmount,
        normalized.guaranteePaid,
        normalized.guaranteePaymentDate,
        normalized.guaranteeStatus,
        normalized.contractFileUrl,
        normalized.contractFileName,
        normalized.status,
        normalized.maintenanceFeeAmount,
        normalized.otherChargesAmount,
        normalized.leaseTotalAmount,
        normalized.guaranteeMonths,
        normalized.noticeMonths,
        normalized.signaturePlace,
        normalized.signatureDate,
        normalized.leaseUsage,
        normalized.billingFrequencyMonths,
      ];
      let nextPlaceholder = 24;
      if (hasLeaseActivityDescriptionColumn) {
        updateColumns.push(`lease_activity_description = $${nextPlaceholder}`);
        values.push(normalized.leaseActivityDescription);
        nextPlaceholder += 1;
      }
      updateColumns.push(`contract_template_code = $${nextPlaceholder}`);
      values.push(normalized.contractTemplateCode);
      nextPlaceholder += 1;
      updateColumns.push(`notes = $${nextPlaceholder}`);
      values.push(normalized.notes);
      nextPlaceholder += 1;
      updateColumns.push(`contract_note = $${nextPlaceholder}`);
      values.push(normalized.contractNote);
      nextPlaceholder += 1;
      updateColumns.push('updated_at = NOW()');
      values.push(this.context.organizationId());
      await client.query(
        `UPDATE leases
         SET ${updateColumns.join(',\n             ')}
         WHERE id = $1 AND organization_id = $${nextPlaceholder} AND deleted_at IS NULL`,
        values,
      );
      await this.upsertLeaseGuarantee(client, id, {
        amount: normalized.guaranteeAmount,
        paid_amount: normalized.guaranteePaid,
        payment_date: normalized.guaranteePaymentDate,
        status: normalized.guaranteeStatus,
      });
      if (body.contract_file_name !== undefined || body.contract_file_url !== undefined || normalized.contractFileName) {
        const existingDocument = await client.query(
          `SELECT id FROM lease_documents
           WHERE lease_id = $1 AND organization_id = $2 AND document_type = 'CONTRACT' AND deleted_at IS NULL
           ORDER BY uploaded_at DESC, id DESC
           LIMIT 1`,
          [id, this.context.organizationId()],
        );
        if (existingDocument.rows[0]) {
          await client.query(
            `UPDATE lease_documents
             SET file_name = COALESCE($2, file_name),
                 file_url = COALESCE($3, file_url)
             WHERE id = $1`,
            [existingDocument.rows[0].id, normalized.contractFileName ?? null, normalized.contractFileUrl ?? null],
          );
        } else if (normalized.contractFileName) {
          await client.query(
            `INSERT INTO lease_documents (lease_id, document_type, file_name, file_url, uploaded_by, organization_id)
             VALUES ($1, 'CONTRACT', $2, $3, $4, $5)`,
            [id, normalized.contractFileName, normalized.contractFileUrl ?? null, this.context.userId() ?? 1, this.context.organizationId()],
          );
        }
      }
      return this.leaseDetail(id);
    });
    if (shouldGenerateImmediateInitialRentInvoice) {
      await this.generateImmediateInitialRentInvoiceIfNeeded(id);
    }
    return lease;
  }

  async leaseDeletionImpact(id: number) {
    return this.db.transaction((client) => this.leaseDeletionImpactInTransaction(client, id));
  }

  async trashLease(id: number, reason: string) {
    const deletionReason = String(reason ?? '').trim();
    if (!deletionReason) {
      throw new BadRequestException('Le motif de suppression est obligatoire.');
    }
    return this.db.transaction(async (client) => {
      const organizationId = this.context.organizationId();
      const userId = this.context.userId() ?? null;
      const leaseResult = await client.query(
        `SELECT id, unit_id, status
         FROM leases
         WHERE id = $1
           AND organization_id = $2
           AND deleted_at IS NULL
           AND archived_at IS NULL`,
        [id, organizationId],
      );
      const lease = requireRow(leaseResult.rows[0], 'Lease') as Record<string, unknown>;
      await client.query(
        `UPDATE leases
         SET deleted_at = NOW(),
             deleted_by = $2,
             deletion_reason = $3,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $4`,
        [id, userId, deletionReason, organizationId],
      );
      if (String(lease.status ?? '').toUpperCase() === 'ACTIVE') {
        await client.query(
          `UPDATE units
           SET status = 'VACANT'
           WHERE id = $1
             AND organization_id = $2
             AND deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1
               FROM leases
               WHERE unit_id = $1
                 AND organization_id = $2
                 AND status = 'ACTIVE'
                 AND deleted_at IS NULL
                 AND archived_at IS NULL
             )`,
          [Number(lease.unit_id), organizationId],
        );
        await this.refreshBuildingLeaseOccupancy(client, Number(lease.unit_id), organizationId);
      }
      await this.writeLeaseAudit(client, 'LEASE_MOVED_TO_TRASH', id, { deletion_reason: deletionReason });
      return { trashed: true, id };
    });
  }

  async restoreLease(id: number) {
    return this.db.transaction(async (client) => {
      const organizationId = this.context.organizationId();
      const leaseResult = await client.query(
        `SELECT *
         FROM leases
         WHERE id = $1
           AND organization_id = $2
           AND deleted_at IS NOT NULL
           AND archived_at IS NULL`,
        [id, organizationId],
      );
      const lease = requireRow(leaseResult.rows[0], 'Lease') as Record<string, unknown>;
      const linkedRecords = await client.query(
        `SELECT t.id AS tenant_id, u.id AS unit_id, b.id AS building_id
         FROM tenants t
         JOIN units u ON u.id = $1 AND u.organization_id = $2 AND u.deleted_at IS NULL
         JOIN buildings b ON b.id = u.building_id AND b.organization_id = $2 AND b.deleted_at IS NULL
         WHERE t.id = $3 AND t.organization_id = $2 AND t.deleted_at IS NULL`,
        [Number(lease.unit_id), organizationId, Number(lease.tenant_id)],
      );
      if (!linkedRecords.rows[0]) {
        throw new ConflictException("Ce contrat ne peut pas etre restaure car le locataire, l unite ou l immeuble lie n existe plus dans l etat actif.");
      }
      if (String(lease.status ?? '').toUpperCase() === 'ACTIVE') {
        await this.ensureNoLeaseConflict(client, Number(lease.unit_id), String(lease.start_date), lease.end_date ? String(lease.end_date) : null, id);
      }
      await client.query(
        `UPDATE leases
         SET deleted_at = NULL,
             deleted_by = NULL,
             deletion_reason = NULL,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $2`,
        [id, organizationId],
      );
      if (String(lease.status ?? '').toUpperCase() === 'ACTIVE') {
        await client.query(
          `UPDATE units
           SET status = 'OCCUPIED'
           WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
          [Number(lease.unit_id), organizationId],
        );
        await this.refreshBuildingLeaseOccupancy(client, Number(lease.unit_id), organizationId);
      }
      await this.writeLeaseAudit(client, 'LEASE_RESTORED', id, {});
      return { restored: true, id };
    });
  }

  async archiveLease(id: number, reason?: string) {
    return this.db.transaction(async (client) => {
      await this.archiveLeaseInTransaction(client, id, reason);
      return { archived: true, id };
    });
  }

  async permanentlyDeleteLease(id: number, reason?: string) {
    return this.db.transaction(async (client) => {
      const organizationId = this.context.organizationId();
      const leaseResult = await client.query(
        `SELECT id, unit_id, status
         FROM leases
         WHERE id = $1
           AND organization_id = $2
           AND deleted_at IS NOT NULL
           AND archived_at IS NULL`,
        [id, organizationId],
      );
      const lease = requireRow(leaseResult.rows[0], 'Lease') as Record<string, unknown>;
      const impact = await this.leaseDeletionImpactInTransaction(client, id);
      if (!impact.canHardDelete) {
        await this.archiveLeaseInTransaction(client, id, String(reason ?? '').trim() || 'Archive automatique apres tentative de suppression definitive');
        return { deleted: false, archived: true, id, impact };
      }
      await client.query('DELETE FROM lease_guarantees WHERE lease_id = $1 AND organization_id = $2', [id, organizationId]);
      await client.query('DELETE FROM leases WHERE id = $1 AND organization_id = $2', [id, organizationId]);
      await client.query(
        `UPDATE units
         SET status = 'VACANT'
         WHERE id = $1
           AND organization_id = $2
           AND deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1
             FROM leases
             WHERE unit_id = $1
               AND organization_id = $2
               AND status = 'ACTIVE'
               AND deleted_at IS NULL
               AND archived_at IS NULL
           )`,
        [Number(lease.unit_id), organizationId],
      );
      await this.writeLeaseAudit(client, 'LEASE_PERMANENTLY_DELETED', id, { reason: String(reason ?? '').trim() || null });
      return { deleted: true, archived: false, id, impact };
    });
  }

  async deleteLease(id: number) {
    return this.db.transaction(async (client) => {
      const organizationId = this.context.organizationId();
      const userId = this.context.userId();
      const leaseResult = await client.query(
        `SELECT id, unit_id, tenant_id, status
         FROM leases
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL AND archived_at IS NULL`,
        [id, organizationId],
      );
      const lease = requireRow(leaseResult.rows[0], 'Lease') as Record<string, unknown>;
      const leaseStatus = String(lease.status ?? '').trim().toUpperCase();
      if (leaseStatus !== 'DRAFT' && leaseStatus !== 'BROUILLON') {
        throw new ConflictException('Seuls les baux en brouillon peuvent être supprimés.');
      }

      const [invoices, contracts, documents] = await Promise.all([
        client.query(
          `SELECT COUNT(*)::INT AS total
           FROM invoices
           WHERE lease_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
          [id, organizationId],
        ),
        client.query(
          `SELECT COUNT(*)::INT AS total
           FROM lease_contract_generations
           WHERE lease_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
          [id, organizationId],
        ),
        client.query(
          `SELECT COUNT(*)::INT AS total
           FROM lease_documents
           WHERE lease_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
          [id, organizationId],
        ),
      ]);

      const invoicesCount = Number(invoices.rows[0]?.total ?? 0);
      const contractsCount = Number(contracts.rows[0]?.total ?? 0);
      const documentsCount = Number(documents.rows[0]?.total ?? 0);
      if (invoicesCount > 0 || contractsCount > 0 || documentsCount > 0) {
        throw new ConflictException(
          'Ce bail possède déjà un historique financier ou contractuel et ne peut pas être supprimé.',
        );
      }

      await client.query(
        `UPDATE lease_guarantees
         SET deleted_at = NOW(), deleted_by = $2
         WHERE lease_id = $1 AND organization_id = $3 AND deleted_at IS NULL`,
        [id, userId ?? null, organizationId],
      );
      await client.query(
        `UPDATE leases
         SET deleted_at = NOW(), deleted_by = $2, updated_at = NOW()
         WHERE id = $1 AND organization_id = $3 AND deleted_at IS NULL`,
        [id, userId ?? null, organizationId],
      );
      await client.query(
        `UPDATE units
         SET status = 'VACANT'
         WHERE id = $1
           AND organization_id = $2
           AND NOT EXISTS (
             SELECT 1
             FROM leases
             WHERE unit_id = $1
               AND organization_id = $2
               AND status = 'ACTIVE'
               AND deleted_at IS NULL
               AND archived_at IS NULL
           )`,
        [Number(lease.unit_id), organizationId],
      );

      return { deleted: true, id };
    });
  }

  async activateLease(id: number) {
    const lease = await this.db.transaction((client) => this.activateLeaseInTransaction(client, id));
    await this.generateImmediateInitialRentInvoiceIfNeeded(id);
    return lease;
  }

  async terminateLease(id: number, reason: string) {
    return this.db.transaction(async (client) => {
      const lease = await client.query(
        `SELECT * FROM leases WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL AND archived_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const row = requireRow(lease.rows[0], 'Lease');
      const { rows } = await client.query(
        `UPDATE leases
         SET status = 'TERMINATED', terminated_at = NOW(), end_date = COALESCE(end_date, CURRENT_DATE), termination_reason = $3, updated_at = NOW()
         WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [id, this.context.organizationId(), reason],
      );
      await client.query(
        `UPDATE units SET status = 'VACANT'
         WHERE id = $1 AND organization_id = $2 AND NOT EXISTS (
           SELECT 1 FROM leases
           WHERE unit_id = $1 AND organization_id = $2 AND status = 'ACTIVE' AND deleted_at IS NULL AND archived_at IS NULL AND id <> $3
         )`,
        [row.unit_id, this.context.organizationId(), id],
      );
      await this.refreshBuildingLeaseOccupancy(client, Number(row.unit_id), this.context.organizationId());
      return rows[0];
    });
  }

  async leaseGuarantee(id: number, leaseFallback?: Record<string, unknown>) {
    if (!(await this.tableExists('lease_guarantees'))) {
      return this.legacyLeaseGuaranteeFallback(id, leaseFallback);
    }
    const { rows } = await this.db.query(
      `SELECT * FROM lease_guarantees WHERE lease_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    return rows[0] ?? this.legacyLeaseGuaranteeFallback(id, leaseFallback);
  }

  async leaseGuaranteePayments(id: number) {
    if (!(await this.tableExists('lease_guarantees')) || !(await this.supportsGuaranteePaymentSchema())) {
      return [];
    }
    const { rows } = await this.db.query(
      `SELECT p.id, p.payment_date, p.amount, p.payment_method, p.reference, p.receipt_number, p.cash_movement_id, p.guarantee_cash_movement_id,
              p.amount_usd, p.amount_cdf, p.total_equivalent_usd
       FROM payments p
       JOIN lease_guarantees g ON g.id = p.lease_guarantee_id
       WHERE g.lease_id = $1
         AND p.organization_id = $2
         AND g.organization_id = $2
         AND p.payment_type = 'GUARANTEE'
         AND p.deleted_at IS NULL
         AND g.deleted_at IS NULL
       ORDER BY p.payment_date DESC, p.id DESC`,
      [id, this.context.organizationId()],
    );
    return rows;
  }

  private legacyLeaseGuaranteeFallback(id: number, lease?: Record<string, unknown>) {
    if (!lease) return null;
    const amount = Number(lease.rental_guarantee_amount ?? lease.guarantee_amount ?? 0);
    const paidAmount = Number(lease.rental_guarantee_paid ?? lease.guarantee_paid ?? 0);
    const status = String(lease.rental_guarantee_status ?? lease.guarantee_status ?? (paidAmount >= amount && amount > 0 ? 'PAID' : paidAmount > 0 ? 'PARTIAL' : 'NOT_PAID'));
    if (amount <= 0 && paidAmount <= 0 && !status) return null;
    return {
      id: null,
      lease_id: id,
      amount,
      paid_amount: paidAmount,
      payment_date: lease.rental_guarantee_payment_date ?? lease.guarantee_payment_date ?? null,
      status,
      historical: true,
    };
  }

  private async supportsGuaranteePaymentSchema() {
    const { rows } = await this.db.query(
      `SELECT COUNT(*)::INT AS column_count
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'payments'
         AND column_name = ANY($1::TEXT[])`,
      [this.guaranteePaymentColumns],
    );
    return Number(rows[0]?.column_count ?? 0) === this.guaranteePaymentColumns.length;
  }

  async leaseDocuments(id: number) {
    const { rows } = await this.db.query(
      `SELECT * FROM lease_documents WHERE lease_id = $1 AND organization_id = $2 AND deleted_at IS NULL ORDER BY uploaded_at DESC`,
      [id, this.context.organizationId()],
    );
    return rows;
  }

  async latestLeaseContract(id: number) {
    const { rows } = await this.db.query(
      `SELECT cg.*
       FROM lease_contract_generations cg
       WHERE cg.lease_id = $1
         AND cg.organization_id = $2
         AND cg.deleted_at IS NULL
       ORDER BY cg.generated_at DESC, cg.id DESC
       LIMIT 1`,
      [id, this.context.organizationId()],
    );
    return rows[0] ?? null;
  }

  async latestLeaseContractDocx(id: number) {
    const { rows } = await this.db.query(
      `SELECT cg.id, cg.lease_id, cg.template_version, cg.template_code, cg.template_hash,
              cg.generated_at, cg.status, cg.docx_file_name, cg.docx_file_url, cg.docx_storage_path,
              cg.docx_file_hash, cg.docx_mime_type
       FROM lease_contract_generations cg
       WHERE cg.lease_id = $1
         AND cg.organization_id = $2
         AND cg.deleted_at IS NULL
         AND cg.docx_file_name IS NOT NULL
         AND cg.docx_file_url IS NOT NULL
         AND cg.status IN ('GENERATED', 'PRINTED', 'SIGNED')
       ORDER BY cg.generated_at DESC, cg.id DESC
       LIMIT 1`,
      [id, this.context.organizationId()],
    );
    const contract = rows[0];
    if (!contract) return null;
    return {
      id: contract.id,
      lease_id: contract.lease_id,
      template_version: contract.template_version,
      template_code: contract.template_code ?? null,
      template_hash: contract.template_hash ?? null,
      generated_at: contract.generated_at,
      status: contract.status,
      docx_file_name: contract.docx_file_name ?? null,
      docx_file_url: contract.docx_file_url ?? null,
      docx_storage_path: contract.docx_storage_path ?? null,
      docx_file_hash: contract.docx_file_hash ?? null,
      docx_mime_type: contract.docx_mime_type ?? null,
    };
  }

  async generateLeaseContract(id: number) {
    if (!this.leasePdfV9Enabled()) {
      return this.generateLeaseContractDocx(id);
    }
    return this.generateLeaseContractPdfV9(id);
  }

  private async generateLeaseContractPdfV9(id: number) {
    const organizationId = this.context.organizationId();
    let leaseId = id;
    let templateCode = 'LEASE_RESIDENTIAL';
    let currentStep = 'started';
    let uploadedPdfForCleanup: { storagePath: string; fileName: string } | undefined;

    try {
      const lease = await this.leaseDetail(id) as Record<string, any>;
      leaseId = Number(lease.id ?? id);
      const company = await this.companySettings();
      const companyData = company as Record<string, any>;
      const landlordName = String(companyData.company_legal_name_resolved ?? companyData.company_legal_name ?? companyData.legal_name ?? companyData.company_name ?? '').trim();
      const tenantName = String(lease.tenant_name ?? '').trim();
      const unitNumber = String(lease.unit_number ?? '').trim();
      const buildingName = String(lease.building_name ?? '').trim();
      const startDate = String(lease.start_date ?? '').trim();
      const monthlyRent = Number(lease.monthly_rent ?? 0);
      if (!landlordName || !tenantName || !unitNumber || !buildingName || !startDate || !Number.isFinite(monthlyRent) || monthlyRent <= 0) {
        throw new BadRequestException('Informations insuffisantes pour generer le contrat PDF');
      }

      const usage = this.normalizeLeaseUsageCode(lease.lease_usage ?? companyData.default_lease_usage ?? lease.usage_type);
      templateCode = this.resolveLeaseTemplateCodeForUsage(usage) ?? templateCode;
      if ((usage === 'COMMERCIAL' || usage === 'PROFESSIONAL' || usage === 'MIXED') && !String(lease.lease_activity_description ?? '').trim()) {
        throw new BadRequestException("Activite ou destination des lieux requise pour generer ce contrat.");
      }

      const generationInstant = new Date();
      const snapshot = this.buildLeaseContractSnapshot(lease, company, generationInstant);
      currentStep = 'context_loaded';
      this.logLeasePdfV9('context_loaded', { leaseId, organizationId, templateCode });

      const renderContext = this.documentRenderer.buildLeaseRenderContext(snapshot);
      const rendered = this.documentTemplate.renderLeaseTemplate(renderContext);
      templateCode = rendered.templateCode;
      currentStep = 'template_loaded';
      this.logLeasePdfV9('template_loaded', {
        leaseId,
        organizationId,
        templateCode,
        templateSource: rendered.templateSource,
        templateRoot: rendered.templateRoot,
        templateRuntime: this.documentTemplate.getRuntimeInfo(),
      });
      currentStep = 'html_rendered';
      this.logLeasePdfV9('html_rendered', {
        leaseId,
        organizationId,
        templateCode,
        htmlBytes: Buffer.byteLength(rendered.html, 'utf8'),
      });

      const chromium = await this.pdfRenderer.getRuntimeInfo();
      currentStep = 'chromium_started';
      this.logLeasePdfV9('chromium_started', {
        leaseId,
        organizationId,
        templateCode,
        executablePath: chromium.executablePath,
        executableExists: chromium.executableExists,
      });

      const pdfBuffer = await this.pdfRenderer.renderA4Pdf(rendered.html);
      const pdfHash = getDocxBufferSha256(pdfBuffer);
      currentStep = 'pdf_generated';
      this.logLeasePdfV9('pdf_generated', {
        leaseId,
        organizationId,
        templateCode,
        pdfBytes: pdfBuffer.byteLength,
        pdfHeader: pdfBuffer.subarray(0, 4).toString(),
      });

      return this.db.transaction(async (client) => {
        const template = await this.activeLeaseContractTemplate(client, rendered.templateCode);
        currentStep = 'db_persist_started';
        this.logLeasePdfV9('db_persist_started', {
          leaseId,
          organizationId,
          templateCode,
        });
        const { rows } = await client.query(
          `INSERT INTO lease_contract_generations
           (organization_id, lease_id, template_id, template_version, generated_content, generated_html, snapshot_json,
            docx_file_name, docx_file_url, pdf_file_name, pdf_file_url, generated_by, status, template_code, template_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7::JSONB, NULL, NULL, NULL, NULL, $8, 'GENERATED', $9, $10)
           RETURNING *`,
          [
            organizationId,
            id,
            template.id,
            9,
            rendered.html,
            rendered.html,
            JSON.stringify({ ...snapshot, renderer: { version: rendered.rendererVersion, templateSource: rendered.templateSource } }),
            this.context.userId() ?? 1,
            rendered.templateCode,
            rendered.templateHash,
          ],
        );
        const contract = rows[0];
        const generatedAt = new Date(contract.generated_at ?? new Date().toISOString());
        const pdfFileName = this.buildLeasePdfFileName(lease.id, contract.id, 9);
        currentStep = 'storage_upload_started';
        this.logLeasePdfV9('storage_upload_started', {
          leaseId,
          organizationId,
          templateCode,
          contractId: contract.id,
          fileName: pdfFileName,
        });
        const storedPdf = await this.persistLeaseContractPdf(id, contract.id, 9, generatedAt, pdfFileName, pdfBuffer);
        uploadedPdfForCleanup = { storagePath: storedPdf.storagePath, fileName: storedPdf.fileName };
        currentStep = 'storage_uploaded';
        this.logLeasePdfV9('storage_uploaded', {
          leaseId,
          organizationId,
          templateCode,
          fileName: storedPdf.fileName,
          storagePath: storedPdf.storagePath,
          mimeType: storedPdf.mimeType,
        });
        this.logLeasePdfV9('db_value_lengths', {
          leaseId,
          organizationId,
          templateCode,
          values: [
            { columnName: 'pdf_file_name', valueLength: storedPdf.fileName.length, maxLengthExpected: 220 },
            { columnName: 'pdf_file_url', valueLength: storedPdf.fileUrl.length, maxLengthExpected: null },
            { columnName: 'status', valueLength: 'GENERATED'.length, maxLengthExpected: 30 },
            { columnName: 'template_code', valueLength: rendered.templateCode.length, maxLengthExpected: 80 },
            { columnName: 'template_hash', valueLength: rendered.templateHash.length, maxLengthExpected: 64 },
            { columnName: 'pdf_hash', valueLength: pdfHash.length, maxLengthExpected: 64 },
          ],
        });

        const { rows: updatedRows } = await client.query(
          `UPDATE lease_contract_generations
           SET pdf_file_name = $3,
               pdf_file_url = $4,
               template_code = $5,
               template_hash = $6
           WHERE id = $1 AND lease_id = $2 AND organization_id = $7
           RETURNING *`,
          [
            contract.id,
            id,
            storedPdf.fileName,
            storedPdf.fileUrl,
            rendered.templateCode,
            rendered.templateHash,
            organizationId,
          ],
        );
        await client.query(
          `UPDATE leases
           SET generated_contract_file_name = $2,
               generated_contract_url = $3,
               contract_generated_at = NOW(),
               contract_template_code = $4,
               updated_at = NOW()
           WHERE id = $1 AND organization_id = $5`,
          [id, storedPdf.fileName, storedPdf.fileUrl, rendered.templateCode, organizationId],
        );
        await client.query(
          `INSERT INTO lease_documents (lease_id, document_type, file_name, file_url, uploaded_by, organization_id)
           VALUES ($1, 'GENERATED_CONTRACT_PDF', $2, $3, $4, $5)`,
          [id, storedPdf.fileName, storedPdf.fileUrl, this.context.userId() ?? 1, organizationId],
        );
        currentStep = 'db_persisted';
        this.logLeasePdfV9('db_persisted', {
          leaseId,
          organizationId,
          templateCode,
          contractId: contract.id,
        });
        uploadedPdfForCleanup = undefined;
        currentStep = 'response_sent';
        this.logLeasePdfV9('response_sent', {
          leaseId,
          organizationId,
          templateCode,
          contractId: contract.id,
        });
        return updatedRows[0];
      });
    } catch (error: any) {
      this.logger.error(
        `[LEASE_PDF_V9] failed leaseId=${leaseId} organizationId=${organizationId} templateCode=${templateCode} step=${currentStep} errorName=${error?.name ?? 'Error'} message=${error?.message ?? '(empty)'} code=${error?.code ?? error?.response?.code ?? '(none)'} status=${error?.status ?? error?.response?.statusCode ?? '(none)'}`,
        error?.stack,
      );
      if (error?.cause) {
        this.logger.error(
          `[LEASE_PDF_V9] causeName=${error.cause?.name ?? 'Error'} causeMessage=${error.cause?.message ?? String(error.cause)} causeCode=${error.cause?.code ?? '(none)'}`,
          error.cause?.stack,
        );
      }
      if (error?.response) {
        this.logger.error(`[LEASE_PDF_V9] response=${JSON.stringify(error.response)}`);
      }
      if (uploadedPdfForCleanup) {
        await this.deleteUploadedLeaseContractStorage(uploadedPdfForCleanup.storagePath)
          .then(() => this.logLeasePdfV9('storage_orphan_cleaned', {
            leaseId,
            organizationId,
            templateCode,
            fileName: uploadedPdfForCleanup?.fileName,
            storagePath: uploadedPdfForCleanup?.storagePath,
          }))
          .catch((cleanupError) => this.logger.error(
            `[LEASE_PDF_V9] storage_orphan_cleanup_failed leaseId=${leaseId} organizationId=${organizationId} storagePath=${uploadedPdfForCleanup?.storagePath} message=${cleanupError?.message ?? cleanupError}`,
            cleanupError?.stack,
          ));
      }
      throw this.mapLeasePdfV9Error(error);
    }
  }

  async generateLeaseContractDocx(id: number) {
    return this.db.transaction(async (client) => {
      const templateRuntime = getLeaseContractTemplateMetadata();
      const lease = await this.leaseDetail(id) as Record<string, any>;
      const company = await this.companySettings();
      const companyData = company as Record<string, any>;
      const landlordName = String(companyData.company_legal_name_resolved ?? companyData.company_legal_name ?? companyData.legal_name ?? companyData.company_name ?? '').trim();
      const landlordRccm = String(companyData.company_rccm ?? '').trim();
      const landlordAddress = String(companyData.company_address_resolved ?? companyData.company_address ?? companyData.address ?? '').trim();
      const landlordRepresentative = String(companyData.legal_representative_name ?? '').trim();
      const landlordRepresentativeTitle = String(companyData.legal_representative_title ?? '').trim();
      const tenantName = String(lease.tenant_name ?? '').trim();
      const unitNumber = String(lease.unit_number ?? '').trim();
      const buildingName = String(lease.building_name ?? '').trim();
      const startDate = String(lease.start_date ?? '').trim();
      const monthlyRent = Number(lease.monthly_rent ?? 0);
      if (!landlordName || !landlordRccm || !landlordAddress || !landlordRepresentative || !landlordRepresentativeTitle || !tenantName || !unitNumber || !buildingName || !startDate || !Number.isFinite(monthlyRent) || monthlyRent <= 0) {
        throw new BadRequestException('Informations insuffisantes pour generer le contrat');
      }
      const templateCode = this.resolveLeaseTemplateCodeForUsage(lease.lease_usage ?? companyData.default_lease_usage ?? lease.usage_type)
        ?? (lease.contract_template_code ? String(lease.contract_template_code).trim() : '');
      if (!templateCode) {
        throw new BadRequestException(this.missingLeaseTemplateMessage(lease.lease_usage ?? companyData.default_lease_usage ?? lease.usage_type));
      }
      if ((templateCode === 'LEASE_COMMERCIAL' || templateCode === 'LEASE_PROFESSIONAL' || templateCode === 'LEASE_MIXED')
        && !String(lease.lease_activity_description ?? '').trim()) {
        throw new BadRequestException("Activite ou destination des lieux requise pour generer ce contrat.");
      }
      const template = await this.activeLeaseContractTemplate(client, templateCode);
      const generationInstant = new Date();
      const snapshot = this.buildLeaseContractSnapshot(lease, company, generationInstant);
      const renderedContent = renderLeaseContractTemplate(template.content, snapshot);
      const placeholders = unresolvedPlaceholders(renderedContent);
      if (placeholders.length) {
        throw new BadRequestException(`Variables de contrat non resolues: ${placeholders.join(', ')}`);
      }
      const renderedHtml = buildLeaseContractHtml(renderedContent, snapshot);
      const { rows } = await client.query(
        `INSERT INTO lease_contract_generations
         (organization_id, lease_id, template_id, template_version, generated_content, generated_html, snapshot_json,
          docx_file_name, docx_file_url, pdf_file_name, pdf_file_url, generated_by, status, template_code, template_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7::JSONB, NULL, NULL, NULL, NULL, $8, 'GENERATED', $9, $10)
         RETURNING *`,
        [
          this.context.organizationId(),
          id,
          template.id,
          template.version,
          renderedContent,
          renderedHtml,
          JSON.stringify(snapshot),
          this.context.userId() ?? 1,
          template.code,
          templateRuntime.sha256,
        ],
      );
      const contract = rows[0];
      const generatedAt = new Date(contract.generated_at ?? new Date().toISOString());
      const generatedStamp = generatedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      const docxFileName = `Contrat_bail_${this.leaseReferenceCode(lease.id)}_contract-${contract.id}-v${template.version}-${generatedStamp}.docx`;
      const docxBuffer = buildLeaseContractDocxBuffer(snapshot, renderedContent);
      const generatedFileHash = getDocxBufferSha256(docxBuffer);
      const storedDocx = await this.persistLeaseContractDocx(id, contract.id, template.version, generatedAt, docxFileName, docxBuffer);
      const { rows: updatedRows } = await client.query(
        `UPDATE lease_contract_generations
         SET docx_file_name = $3,
             docx_file_url = $4,
             docx_storage_path = $5,
             docx_file_hash = $6,
             docx_mime_type = $7,
             template_code = $8,
             template_hash = $9
         WHERE id = $1 AND lease_id = $2 AND organization_id = $10
         RETURNING *`,
        [
          contract.id,
          id,
          storedDocx.fileName,
          storedDocx.fileUrl,
          storedDocx.storagePath,
          generatedFileHash,
          storedDocx.mimeType,
          template.code,
          templateRuntime.sha256,
          this.context.organizationId(),
        ],
      );
      await client.query(
        `UPDATE leases
         SET generated_contract_file_name = $2,
             generated_contract_url = $3,
             contract_generated_at = NOW(),
             contract_template_code = $4,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $5`,
        [id, storedDocx.fileName, storedDocx.fileUrl, template.code, this.context.organizationId()],
      );
      await client.query(
        `INSERT INTO lease_documents (lease_id, document_type, file_name, file_url, uploaded_by, organization_id)
         VALUES ($1, 'GENERATED_CONTRACT', $2, $3, $4, $5)`,
        [id, storedDocx.fileName, storedDocx.fileUrl, this.context.userId() ?? 1, this.context.organizationId()],
      );
      console.info(
        '[lease-docx]',
        JSON.stringify({
          leaseId: id,
          contractId: contract.id,
          templateCode: template.code,
          templateVersion: template.version,
          templatePath: templateRuntime.path,
          templateSize: templateRuntime.size,
          templateHash: templateRuntime.sha256,
          generatedFileHash,
          storagePath: storedDocx.storagePath,
          fileName: storedDocx.fileName,
          mimeType: storedDocx.mimeType,
        }),
      );
      return updatedRows[0];
    });
  }

  async downloadLeaseContractDocx(leaseId: number, contractId: number) {
    const { rows } = await this.db.query(
      `SELECT cg.id, cg.lease_id, cg.template_version, cg.generated_at, cg.docx_file_name, cg.docx_file_url, cg.docx_storage_path,
              cg.docx_mime_type, cg.docx_file_hash, cg.pdf_file_name, cg.pdf_file_url,
              l.lease_number
       FROM lease_contract_generations cg
       JOIN leases l ON l.id = cg.lease_id AND l.organization_id = cg.organization_id
       WHERE cg.id = $1 AND cg.lease_id = $2 AND cg.organization_id = $3 AND cg.deleted_at IS NULL`,
      [contractId, leaseId, this.context.organizationId()],
    );
    const contract = requireRow(rows[0], 'Lease contract generation');
    const pdfFileName = String(contract.pdf_file_name ?? '').trim();
    const pdfFileUrl = String(contract.pdf_file_url ?? '').trim();
    const pdfDownloadName = `${this.leaseReferenceCodeFromNumber(contract.lease_number ?? leaseId)}.pdf`;
    if (pdfFileName && pdfFileUrl) {
      if (pdfFileUrl.startsWith('data:')) {
        return { ...this.dataUrlFile(pdfFileUrl, pdfFileName), downloadName: pdfDownloadName };
      }
      const generatedAt = new Date(contract.generated_at ?? new Date().toISOString());
      const templateVersion = Number(contract.template_version ?? 9);
      const storagePath = this.leaseContractStoragePath(leaseId, contractId, templateVersion, generatedAt, pdfFileName);
      try {
        return { ...(await this.downloadLeaseContractStorage(storagePath, pdfFileName, LEASE_PDF_MIME_TYPE)), downloadName: pdfDownloadName };
      } catch (error: any) {
        const fallbackStoragePath = await this.findLeaseContractStoragePathByPrefix(leaseId, contractId, templateVersion, pdfFileName);
        if (!fallbackStoragePath) {
          throw error;
        }
        return { ...(await this.downloadLeaseContractStorage(fallbackStoragePath, pdfFileName, LEASE_PDF_MIME_TYPE)), downloadName: pdfDownloadName };
      }
    }
    const fileName = String(contract.docx_file_name ?? '').trim();
    const fileUrl = String(contract.docx_file_url ?? '').trim();
    const storagePath = String(contract.docx_storage_path ?? '').trim();
    if (!fileName || !fileUrl) {
      throw new BadRequestException('Aucun contrat genere pour ce bail');
    }
    if (fileUrl.startsWith('data:')) {
      return this.dataUrlFile(fileUrl, fileName);
    }
    return this.downloadLeaseContractStorage(storagePath || this.legacyLeaseContractStoragePath(leaseId, contractId, fileName), fileName);
  }

  async markLeaseContractPrinted(leaseId: number, contractId: number) {
    const { rows } = await this.db.query(
      `UPDATE lease_contract_generations
       SET printed_at = NOW(),
           status = CASE WHEN status = 'SIGNED' THEN status ELSE 'PRINTED' END
       WHERE id = $1 AND lease_id = $2 AND organization_id = $3 AND deleted_at IS NULL
       RETURNING *`,
      [contractId, leaseId, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Lease contract generation');
  }

  async markLeaseContractSigned(leaseId: number, contractId: number) {
    const { rows } = await this.db.query(
      `UPDATE lease_contract_generations
       SET signed_at = NOW(), status = 'SIGNED'
       WHERE id = $1 AND lease_id = $2 AND organization_id = $3 AND deleted_at IS NULL
       RETURNING *`,
      [contractId, leaseId, this.context.organizationId()],
    );
    const contract = requireRow(rows[0], 'Lease contract generation');
    await this.db.query(
      `UPDATE leases
       SET contract_signed_at = COALESCE(contract_signed_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [leaseId, this.context.organizationId()],
    );
    return contract;
  }

  async uploadSignedLeaseContract(leaseId: number, contractId: number, body: Record<string, unknown>) {
    const fileName = String(body.file_name ?? body.signed_contract_file_name ?? '').trim();
    if (!fileName) throw new BadRequestException('Nom du contrat signe requis');
    const fileUrl = body.file_url ?? body.signed_contract_file_url ?? null;
    const { rows } = await this.db.query(
      `UPDATE lease_contract_generations
       SET signed_contract_file_name = $3,
           signed_contract_file_url = $4,
           signed_at = NOW(),
           uploaded_by = $5,
           status = 'SIGNED'
       WHERE id = $1 AND lease_id = $2 AND organization_id = $6 AND deleted_at IS NULL
       RETURNING *`,
      [contractId, leaseId, fileName, fileUrl, this.context.userId() ?? 1, this.context.organizationId()],
    );
    const contract = requireRow(rows[0], 'Lease contract generation');
    await this.db.query(
      `UPDATE leases
       SET signed_contract_file_name = $2,
           signed_contract_url = $3,
           contract_signed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $4`,
      [leaseId, fileName, fileUrl, this.context.organizationId()],
    );
    await this.db.query(
      `INSERT INTO lease_documents (lease_id, document_type, file_name, file_url, uploaded_by, organization_id)
       VALUES ($1, 'SIGNED_CONTRACT', $2, $3, $4, $5)`,
      [leaseId, fileName, fileUrl, this.context.userId() ?? 1, this.context.organizationId()],
    );
    return contract;
  }

  async messageTemplates() {
    return this.findAll('message_templates', 'channel, name');
  }

  async createMessageTemplate(body: Record<string, unknown>) {
    return this.insert(
      'message_templates',
      {
        ...body,
        channel: String(body.channel ?? 'EMAIL').toUpperCase(),
        variables: this.normalizeVariables(body.variables),
        status: body.status ?? 'ACTIVE',
        created_by: this.context.userId() ?? body.created_by ?? 1,
      },
      ['code', 'name', 'channel', 'subject', 'body', 'variables', 'status', 'created_by'],
    );
  }

  async updateMessageTemplate(id: number, body: Record<string, unknown>) {
    const payload = { ...body };
    if (payload.channel) payload.channel = String(payload.channel).toUpperCase();
    if (payload.variables !== undefined) payload.variables = this.normalizeVariables(payload.variables);
    return this.updateById('message_templates', id, { ...payload, updated_at: new Date() }, [
      'code',
      'name',
      'channel',
      'subject',
      'body',
      'variables',
      'status',
      'updated_at',
    ]);
  }

  async deactivateMessageTemplate(id: number) {
    return this.updateById('message_templates', id, { status: 'INACTIVE', updated_at: new Date() }, ['status', 'updated_at']);
  }

  async communicationLogs(channel: string) {
    return this.findAll(this.logTableFor(channel), 'created_at DESC');
  }

  async sendCommunication(channel: string, body: Record<string, unknown>) {
    const target = this.logTableFor(channel);
    const template = body.template_code ? await this.activeTemplate(String(body.template_code), channel) : null;
    const variables = this.objectValue(body.variables);
    const message = template ? this.renderTemplate(String(template.body), variables) : String(body.message ?? '');
    const subject = template?.subject ? this.renderTemplate(String(template.subject), variables) : body.subject ? String(body.subject) : null;
    const recipient = String(body.recipient ?? body.to ?? '').trim();
    if (!recipient) throw new BadRequestException('Destinataire requis');
    if (!message.trim()) throw new BadRequestException('Message requis');
    if (target === 'email_logs') {
      const result = await this.emailService.send({
        to: recipient,
        cc: body.cc ? String(body.cc).split(',').map((item) => item.trim()) : null,
        bcc: body.bcc ? String(body.bcc).split(',').map((item) => item.trim()) : null,
        subject: subject ?? 'Notification',
        text: message,
        html: body.html ? String(body.html) : null,
        organizationId: this.context.organizationId(),
        templateCode: body.template_code ? String(body.template_code) : null,
        relatedEntityType: body.related_entity_type ? String(body.related_entity_type) : null,
        relatedEntityId: body.related_entity_id ? Number(body.related_entity_id) : null,
        createdBy: Number(body.created_by ?? this.context.userId() ?? 1),
        idempotencyKey: body.idempotency_key ? String(body.idempotency_key) : null,
        forceSend: Boolean(body.force_send),
        metadata: variables,
      });
      const log = result.logId
        ? await this.db.query(`SELECT * FROM email_logs WHERE id = $1`, [result.logId])
        : { rows: [null] as Array<Record<string, unknown> | null> };
      return { ...result, log: log.rows[0] };
    }
    const columns =
      ['recipient', 'message', 'status', 'provider_response', 'related_entity_type', 'related_entity_id', 'sent_at', 'created_by', 'organization_id'];
    const commonValues = [
      recipient,
      message,
      'SIMULATED',
      JSON.stringify({ provider: 'LOCAL_SIMULATOR', channel: channel.toUpperCase(), template_code: body.template_code ?? null }),
      body.related_entity_type ?? null,
      body.related_entity_id ?? null,
      new Date(),
      this.context.userId() ?? body.created_by ?? 1,
      this.context.organizationId(),
    ];
    const placeholders = columns.map((_, index) => `$${index + 1}`);
    const { rows } = await this.db.query(`INSERT INTO ${target} (${columns.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`, commonValues);
    return { success: true, simulated: true, log: rows[0] };
  }

  async remindInvoice(id: number, body: Record<string, unknown>) {
    const organizationId = this.context.organizationId();
    const channel = String(body.channel ?? '').toUpperCase();
    const skipDelivery = body.skip_delivery === true;
    if (!['EMAIL', 'SMS', 'WHATSAPP'].includes(channel)) throw new BadRequestException('Canal de relance invalide');

    const { rows } = await this.db.query(
      `SELECT i.id, i.invoice_number, i.total, i.tenant_id, i.organization_id,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, t.email, t.phone
       FROM invoices i
       JOIN tenants t ON t.id = i.tenant_id
       WHERE i.id = $1 AND i.organization_id = $2 AND i.deleted_at IS NULL`,
      [id, organizationId],
    );
    const invoice = requireRow(rows[0], 'Invoice');
    const recipient = channel === 'EMAIL' ? invoice.email : invoice.phone;
    if (!skipDelivery && !recipient) throw new BadRequestException(channel === 'EMAIL' ? 'Adresse email locataire absente' : 'Téléphone locataire absent');

    const message = body.message
      ? String(body.message)
      : this.defaultReminderMessage(channel, {
          tenant_name: invoice.tenant_name,
          invoice_number: invoice.invoice_number,
          amount: Number(invoice.total).toLocaleString('fr-FR', { maximumFractionDigits: 2 }),
          currency: 'USD',
        });

    const communication = skipDelivery
      ? null
      : channel === 'EMAIL'
        ? await this.emailService.sendInvoiceReminderEmail({
            organizationId,
            invoiceId: id,
            invoiceNumber: String(invoice.invoice_number),
            tenantName: String(invoice.tenant_name ?? 'Locataire'),
            tenantEmail: invoice.email ? String(invoice.email) : null,
            amount: Number(invoice.total ?? 0),
            currency: 'USD',
            dueDate: null,
            stage: String(body.stage ?? 'MANUAL'),
            message,
            createdBy: this.context.userId() ?? 1,
            idempotencyKey: body.idempotency_key
              ? String(body.idempotency_key)
              : this.emailService.buildIdempotencyKey([organizationId, 'INVOICE_REMINDER', id, channel, String(body.stage ?? 'MANUAL'), message]),
          })
        : await this.sendCommunication(channel, {
            recipient,
            subject: channel === 'EMAIL' ? `Relance facture ${invoice.invoice_number}` : undefined,
            message,
            related_entity_type: 'invoice',
            related_entity_id: id,
          });
    const communicationStatus = skipDelivery
      ? String(body.status ?? 'SENT').toUpperCase()
      : String((communication as { status?: string; log?: { status?: string } })?.status ?? (communication as { log?: { status?: string } })?.log?.status ?? 'SIMULATED').toUpperCase();
    const status = communicationStatus === 'FAILED'
      ? 'FAILED'
      : communicationStatus === 'SENT'
        ? 'SENT'
        : communicationStatus === 'SKIPPED'
          ? 'SKIPPED'
          : 'SIMULATED';
    const remindedAt = new Date();
    const reminder = await this.db.query(
      `INSERT INTO invoice_reminders (organization_id, invoice_id, tenant_id, channel, message, status, reminded_at, reminded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [organizationId, id, invoice.tenant_id, channel, message, status, remindedAt, this.context.userId() ?? 1],
    );
    await this.db.query(
      `UPDATE invoices
       SET last_reminder_at = $1,
           reminder_count = COALESCE(reminder_count, 0) + 1
       WHERE id = $2 AND organization_id = $3`,
      [remindedAt, id, organizationId],
    );
    return { success: true, status, reminder: reminder.rows[0], communication };
  }

  private defaultReminderMessage(channel: string, variables: Record<string, unknown>) {
    if (channel === 'EMAIL') {
      return `Bonjour ${variables.tenant_name},\nSauf erreur de notre part, votre facture ${variables.invoice_number} d'un montant de ${variables.amount} ${variables.currency} reste impayée.\nMerci de régulariser votre situation.`;
    }
    return `Bonjour ${variables.tenant_name}, votre facture ${variables.invoice_number} de ${variables.amount} ${variables.currency} reste impayée. Merci de régulariser.`;
  }

  async notifications() {
    const { rows } = await this.db.query(
      `SELECT n.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM notifications n
       LEFT JOIN app_users u ON u.id = n.user_id
       WHERE n.organization_id = $1
         AND n.deleted_at IS NULL
         AND (n.user_id IS NULL OR n.user_id = $2)
       ORDER BY CASE n.status WHEN 'UNREAD' THEN 0 WHEN 'READ' THEN 1 ELSE 2 END, n.created_at DESC`,
      [this.context.organizationId(), this.context.userId()],
    );
    return rows;
  }

  async createNotification(body: Record<string, unknown>) {
    return this.insert(
      'notifications',
      {
        ...body,
        priority: String(body.priority ?? 'NORMAL').toUpperCase(),
        status: body.status ?? 'UNREAD',
        created_by: this.context.userId() ?? body.created_by ?? 1,
      },
      ['user_id', 'title', 'message', 'priority', 'status', 'source', 'related_entity_type', 'related_entity_id', 'link_path', 'created_by'],
    );
  }

  async markNotificationRead(id: number) {
    return this.updateById('notifications', id, { status: 'READ', read_at: new Date() }, ['status', 'read_at']);
  }

  async archiveNotification(id: number) {
    return this.updateById('notifications', id, { status: 'ARCHIVED', archived_at: new Date() }, ['status', 'archived_at']);
  }

  async companySettings() {
    const { rows } = await this.db.query(
      `SELECT *,
              COALESCE(company_legal_name, legal_name, company_name) AS company_legal_name_resolved,
              COALESCE(company_address, address) AS company_address_resolved
       FROM company_settings
       WHERE organization_id = $1 AND deleted_at IS NULL`,
      [this.context.organizationId()],
    );
    const row = rows[0] ?? (await this.createDefaultCompanySettings());
    return this.companySettingsRow(row);
  }

  async uploadCompanyFile(kind: string, file?: { originalname: string; mimetype: string; size: number; buffer: Buffer }) {
    const resolvedKind = this.normalizeCompanyFileKind(kind);
    if (!file) {
      throw new BadRequestException('Fichier requis');
    }
    this.validateCompanyFile(file);
    const fileName = this.originalFileName(file.originalname);
    await this.uploadToCompanyStorage(resolvedKind, fileName, file);
    const { rows } = await this.db.query(
      `UPDATE company_settings
       SET ${resolvedKind}_file_name = $2,
           ${resolvedKind}_file_url = $3,
           updated_by = $4,
           updated_at = NOW()
       WHERE organization_id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [this.context.organizationId(), fileName, this.companyFileRoute(resolvedKind), this.context.userId() ?? 1],
    );
    return this.companySettingsRow(rows[0]);
  }

  async deleteCompanyFile(kind: string) {
    const resolvedKind = this.normalizeCompanyFileKind(kind);
    const row = requireRow(await this.companySettingsRaw(), 'Company settings');
    const fileName = row[`${resolvedKind}_file_name`] ?? this.legacyFileName(row[`${resolvedKind}_file_url`]);
    if (fileName) {
      await this.deleteFromCompanyStorage(resolvedKind, String(fileName));
    }
    const { rows } = await this.db.query(
      `UPDATE company_settings
       SET ${resolvedKind}_file_name = NULL,
           ${resolvedKind}_file_url = NULL,
           updated_by = $2,
           updated_at = NOW()
       WHERE organization_id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [this.context.organizationId(), this.context.userId() ?? 1],
    );
    return this.companySettingsRow(rows[0]);
  }

  async companyFile(kind: string) {
    const resolvedKind = this.normalizeCompanyFileKind(kind);
    const row = requireRow(await this.companySettingsRaw(), 'Company settings');
    const fileName = row[`${resolvedKind}_file_name`] ?? this.legacyFileName(row[`${resolvedKind}_file_url`]);
    if (!fileName) {
      throw new BadRequestException('Aucun fichier disponible');
    }
    return this.downloadCompanyStorage(resolvedKind, String(fileName));
  }

  async exchangeRate() {
    const { rows } = await this.db.query(
      `SELECT id, organization_id, base_currency, quote_currency, rate, effective_date, is_active, created_by, created_at, updated_at
       FROM exchange_rates
       WHERE organization_id = $1 AND deleted_at IS NULL AND is_active = TRUE
         AND base_currency = 'USD'
         AND quote_currency = 'CDF'
       ORDER BY effective_date DESC, id DESC
       LIMIT 1`,
      [this.context.organizationId()],
    );
    const row = rows[0];
    return row
      ? {
        id: row.id,
        organization_id: row.organization_id,
        fromCurrency: row.base_currency,
        toCurrency: row.quote_currency,
        rate: Number(row.rate),
        effectiveDate: this.toDateOnly(row.effective_date),
        isActive: row.is_active,
        createdBy: row.created_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }
      : null;
  }

  async updateExchangeRate(body: Record<string, unknown>) {
    const rate = Number(body.rate ?? 0);
    if (!Number.isFinite(rate) || !(rate > 0)) throw new BadRequestException('Le taux doit etre superieur a 0');
    const effectiveDate = String(body.effectiveDate ?? body.effective_date ?? new Date().toISOString().slice(0, 10));
    return this.db.transaction(async (client) => {
      await client.query(
        `UPDATE exchange_rates
         SET is_active = FALSE, updated_at = NOW()
         WHERE organization_id = $1 AND deleted_at IS NULL AND is_active = TRUE
           AND base_currency = 'USD'
           AND quote_currency = 'CDF'`,
        [this.context.organizationId()],
      );
      const { rows } = await client.query(
        `INSERT INTO exchange_rates (organization_id, base_currency, quote_currency, rate, effective_date, is_active, created_by)
         VALUES ($1, 'USD', 'CDF', $2, $3, TRUE, $4)
         RETURNING *`,
        [this.context.organizationId(), rate, effectiveDate, this.context.userId() ?? 1],
      );
      const row = rows[0];
      return {
        id: row.id,
        organization_id: row.organization_id,
        fromCurrency: row.base_currency,
        toCurrency: row.quote_currency,
        rate: Number(row.rate),
        effectiveDate: this.toDateOnly(row.effective_date),
        isActive: row.is_active,
        createdBy: row.created_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  private toDateOnly(value: unknown) {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
      const year = value.getFullYear();
      const month = String(value.getMonth() + 1).padStart(2, '0');
      const day = String(value.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
    const text = String(value);
    return text.length >= 10 ? text.slice(0, 10) : text;
  }

  async updateCompanySettings(body: Record<string, unknown>) {
    await this.companySettings();
    const normalizedBody: Record<string, unknown> = { ...body };
    if (normalizedBody.company_legal_name === undefined && normalizedBody.legal_name !== undefined) {
      normalizedBody.company_legal_name = normalizedBody.legal_name;
    }
    if (normalizedBody.legal_name === undefined && normalizedBody.company_legal_name !== undefined) {
      normalizedBody.legal_name = normalizedBody.company_legal_name;
    }
    if (normalizedBody.company_address === undefined && normalizedBody.address !== undefined) {
      normalizedBody.company_address = normalizedBody.address;
    }
    if (normalizedBody.address === undefined && normalizedBody.company_address !== undefined) {
      normalizedBody.address = normalizedBody.company_address;
    }
    const allowed = [
      'logo_url',
      'invoice_logo_url',
      'signature_url',
      'stamp_url',
      'company_name',
      'legal_name',
      'company_legal_name',
      'company_acronym',
      'company_legal_form',
      'company_rccm',
      'company_national_id',
      'company_tax_id',
      'address',
      'company_address',
      'company_commune',
      'company_city',
      'company_country',
      'phone',
      'email',
      'website',
      'legal_representative_name',
      'legal_representative_title',
      'legal_representative_civility',
      'currency',
      'language',
      'timezone',
      'invoice_footer',
      'paper_format',
      'invoice_bottom_text',
      'logo_file_name',
      'logo_file_url',
      'signature_file_name',
      'signature_file_url',
      'stamp_file_name',
      'stamp_file_url',
      'default_lease_duration_months',
      'default_notice_months',
      'default_guarantee_months',
      'default_signature_place',
      'default_lease_usage',
      'default_contract_template_code',
    ];
    const keys = allowed.filter((key) => normalizedBody[key] !== undefined);
    if (!keys.length) throw new BadRequestException('No data provided');
    const assignments = keys.map((key, index) => `${key} = $${index + 2}`);
    const { rows } = await this.db.query(
      `UPDATE company_settings
       SET ${assignments.join(', ')}, updated_by = $${keys.length + 2}, updated_at = NOW()
       WHERE organization_id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [this.context.organizationId(), ...keys.map((key) => normalizedBody[key]), this.context.userId() ?? 1],
    );
    return this.companySettingsRow(requireRow(rows[0], 'Company settings'));
  }

  async referenceData(type?: string) {
    const params: unknown[] = [this.context.organizationId()];
    let where = 'organization_id = $1 AND deleted_at IS NULL';
    if (type) {
      params.push(type);
      where += ' AND type = $2';
    }
    const { rows } = await this.db.query(
      `SELECT * FROM reference_data WHERE ${where} ORDER BY type, sort_order, label`,
      params,
    );
    return rows;
  }

  async createReferenceData(body: Record<string, unknown>) {
    return this.insert(
      'reference_data',
      {
        ...body,
        code: String(body.code ?? '').toUpperCase().trim(),
        status: body.status ?? 'ACTIVE',
        sort_order: Number(body.sort_order ?? 0),
        created_by: this.context.userId() ?? body.created_by ?? 1,
      },
      ['type', 'code', 'label', 'description', 'sort_order', 'status', 'created_by'],
    );
  }

  async updateReferenceData(id: number, body: Record<string, unknown>) {
    const payload = { ...body };
    if (payload.code) payload.code = String(payload.code).toUpperCase().trim();
    if (payload.sort_order !== undefined) payload.sort_order = Number(payload.sort_order);
    return this.updateById('reference_data', id, { ...payload, updated_by: this.context.userId() ?? 1, updated_at: new Date() }, [
      'type',
      'code',
      'label',
      'description',
      'sort_order',
      'status',
      'updated_by',
      'updated_at',
    ]);
  }

  async deactivateReferenceData(id: number) {
    return this.updateById('reference_data', id, { status: 'INACTIVE', updated_by: this.context.userId() ?? 1, updated_at: new Date() }, [
      'status',
      'updated_by',
      'updated_at',
    ]);
  }

  publisherServices() {
    return [
      'Personnalisation facture',
      'Creation rapport personnalise',
      'Migration donnees',
      'Formation utilisateurs',
      'Integration SMS/WhatsApp reelle',
      'Sauvegarde externalisee',
      'Support premium',
      'Developpement specifique',
    ].map((title) => ({ title, action: 'Contacter l editeur' }));
  }

  async restrictedSettings() {
    await this.auditRead('PUBLISHER_SETTINGS_VIEWED', 'settings', 'restricted');
    return [
      'Numerotation avancee',
      'Workflows avances',
      'Permissions avancees',
      'Modeles PDF',
      'Rapports personnalises',
      'Automatisations avancees',
      'Configuration cloud',
      'Securite',
      'Sauvegardes',
      'Integrations providers email/SMS/WhatsApp reels',
    ].map((label) => ({ label, status: 'Reserve editeur' }));
  }

  async emailNotificationSettings() {
    return this.emailService.emailSettingsSummary(this.context.organizationId());
  }

  async sendTestEmail(recipient: string) {
    return this.emailService.sendTestEmail(recipient, this.context.organizationId(), this.context.userId() ?? 1);
  }

  async guaranteeCashOverview(filters: Record<string, unknown> = {}) {
    await this.ensureGuaranteeCashSchema();
    const { where, values } = this.guaranteeCashWhere(filters);
    const { rows } = await this.db.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'IN' THEN COALESCE(equivalent_usd, amount) ELSE 0 END), 0)::FLOAT AS total_in,
         COALESCE(SUM(CASE WHEN type = 'OUT' THEN COALESCE(equivalent_usd, amount) ELSE 0 END), 0)::FLOAT AS total_out,
         COALESCE(SUM(CASE WHEN type = 'IN' THEN COALESCE(equivalent_usd, amount) ELSE -COALESCE(equivalent_usd, amount) END), 0)::FLOAT AS balance_usd,
         COUNT(*)::INT AS movement_count,
         MAX(movement_date) AS last_movement_date
       FROM guarantee_cash_movements gcm
       ${where}`,
      values,
    );
    const last = await this.db.query(
      `SELECT gcm.*, l.lease_number,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS user_name
       FROM guarantee_cash_movements gcm
       LEFT JOIN leases l ON l.id = gcm.lease_id
       LEFT JOIN tenants t ON t.id = gcm.tenant_id
       LEFT JOIN app_users u ON u.id = gcm.created_by
       ${where}
       ORDER BY gcm.movement_date DESC, gcm.id DESC
       LIMIT 1`,
      values,
    );
    return { ...(rows[0] ?? {}), last_movement: last.rows[0] ?? null };
  }

  async guaranteeCashMovements(filters: Record<string, unknown> = {}) {
    await this.ensureGuaranteeCashSchema();
    const hasShareholderSchema = await this.hasShareholderPayoutSchema();
    const { where, values } = this.guaranteeCashWhere(filters);
    const shareholderSelect = hasShareholderSchema
      ? `,
              spl.batch_id AS shareholder_batch_id,
              spl.shareholder_id,
              sh.display_name AS shareholder_name`
      : `,
              NULL::INT AS shareholder_batch_id,
              NULL::INT AS shareholder_id,
              NULL::VARCHAR AS shareholder_name`;
    const shareholderJoin = hasShareholderSchema
      ? `
       LEFT JOIN shareholder_payout_lines spl ON spl.guarantee_cash_movement_id = gcm.id AND spl.organization_id = gcm.organization_id
       LEFT JOIN shareholders sh ON sh.id = spl.shareholder_id AND sh.organization_id = spl.organization_id`
      : '';
    const { rows } = await this.db.query(
      `SELECT gcm.*, l.lease_number,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS user_name
              ${shareholderSelect}
       FROM guarantee_cash_movements gcm
       LEFT JOIN leases l ON l.id = gcm.lease_id
       LEFT JOIN tenants t ON t.id = gcm.tenant_id
       LEFT JOIN app_users u ON u.id = gcm.created_by
       ${shareholderJoin}
       ${where}
       ORDER BY gcm.movement_date DESC, gcm.id DESC`,
      values,
    );
    return rows;
  }

  async trashedGuaranteeCashMovements() {
    await this.ensureGuaranteeCashSchema();
    const hasShareholderSchema = await this.hasShareholderPayoutSchema();
    const shareholderSelect = hasShareholderSchema
      ? `,
              spl.batch_id AS shareholder_batch_id,
              sh.display_name AS shareholder_name`
      : `,
              NULL::INT AS shareholder_batch_id,
              NULL::VARCHAR AS shareholder_name`;
    const shareholderJoin = hasShareholderSchema
      ? `
       LEFT JOIN shareholder_payout_lines spl ON spl.guarantee_cash_movement_id = gcm.id AND spl.organization_id = gcm.organization_id
       LEFT JOIN shareholders sh ON sh.id = spl.shareholder_id AND sh.organization_id = spl.organization_id`
      : '';
    const { rows } = await this.db.query(
      `SELECT gcm.id,
              gcm.movement_type,
              gcm.type,
              gcm.amount,
              gcm.currency,
              gcm.equivalent_usd,
              gcm.movement_date,
              gcm.reference,
              gcm.reason,
              gcm.notes,
              gcm.payment_id,
              gcm.lease_guarantee_id,
              gcm.lease_id,
              gcm.deleted_at,
              gcm.deletion_reason,
              gcm.organization_id,
              l.lease_number,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS deleted_by_name,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name
              ${shareholderSelect}
       FROM guarantee_cash_movements gcm
       LEFT JOIN leases l ON l.id = gcm.lease_id
       LEFT JOIN tenants t ON t.id = gcm.tenant_id
       LEFT JOIN app_users u ON u.id = gcm.deleted_by
       ${shareholderJoin}
       WHERE gcm.organization_id = $1
         AND gcm.deleted_at IS NOT NULL
       ORDER BY gcm.deleted_at DESC, gcm.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async createGuaranteeCashExpense(body: Record<string, unknown>) {
    await this.ensureGuaranteeCashSchema();
    const amount = Number(body.amount ?? 0);
    const currency = String(body.currency ?? 'USD').toUpperCase();
    const reason = String(body.reason ?? '').trim();
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Montant de sortie invalide.');
    }
    if (!['USD', 'CDF'].includes(currency)) {
      throw new BadRequestException('Devise invalide.');
    }
    if (!reason) {
      throw new BadRequestException('Le motif est obligatoire.');
    }
    const exchangeRate = currency === 'CDF' ? await this.exchangeRate() : null;
    const exchangeRateUsed = Number(body.exchange_rate_used ?? exchangeRate?.rate ?? 0) || null;
    const exchangeRateDate = body.exchange_rate_date ?? exchangeRate?.effectiveDate ?? null;
    if (currency === 'CDF' && (!exchangeRateUsed || exchangeRateUsed <= 0)) {
      throw new BadRequestException('Taux de change requis pour une sortie en CDF.');
    }
    return this.db.transaction(async (client) => {
      const movement = await this.createGuaranteeCashMovementInTransaction(client, {
        movement_type: 'GARANTY_EXPENSE',
        type: 'OUT',
        amount,
        currency,
        equivalent_usd: currency === 'CDF' && exchangeRateUsed ? Number((amount / exchangeRateUsed).toFixed(2)) : amount,
        movement_date: body.movement_date ?? new Date().toISOString().slice(0, 10),
        reference: body.reference ?? null,
        reason,
        notes: body.notes ?? null,
        exchange_rate_used: exchangeRateUsed,
        exchange_rate_date: exchangeRateDate,
      });
      await this.auditGuaranteeCash(client, 'GARANTY_EXPENSE', movement.id, { amount, currency, reason });
      return movement;
    });
  }

  async deleteGuaranteeCashMovement(id: number, body?: Record<string, unknown>) {
    await this.ensureGuaranteeCashSchema();
    if (!this.hasPermission('guarantee_cash.delete')) {
      throw new ForbiddenException('Permission requise pour supprimer un mouvement de caisse garanties.');
    }
    const deletionReason = String(body?.reason ?? '').trim();
    if (!deletionReason) {
      throw new BadRequestException('Le motif de suppression est obligatoire.');
    }
    return this.db.transaction(async (client) => {
      const supportsShareholderPayoutLineId = await this.columnExists('guarantee_cash_movements', 'shareholder_payout_line_id');
      const movementResult = await client.query(
        `SELECT id, movement_type, type, payment_id, lease_guarantee_id, lease_id, amount, currency, equivalent_usd, reference
                ${supportsShareholderPayoutLineId ? ', shareholder_payout_line_id' : ', NULL::INT AS shareholder_payout_line_id'}
         FROM guarantee_cash_movements
         WHERE id = $1
           AND organization_id = $2
           AND deleted_at IS NULL
         FOR UPDATE`,
        [id, this.context.organizationId()],
      );
      const movement = requireRow(movementResult.rows[0], 'Guarantee cash movement') as Record<string, unknown>;
      const movementType = String(movement.movement_type ?? '').toUpperCase();

      if (movementType === 'SHAREHOLDER_PAYOUT') {
        const directPayoutLineId = Number(movement.shareholder_payout_line_id ?? 0) || null;
        if (directPayoutLineId) {
          const directLineResult = await client.query(
            `SELECT id
             FROM shareholder_payout_lines
             WHERE id = $1
               AND organization_id = $2
               AND deleted_at IS NULL
             LIMIT 1
             FOR UPDATE`,
            [directPayoutLineId, this.context.organizationId()],
          );
          if (directLineResult.rows[0]) {
            return this.trashShareholderPayoutInTransaction(client, Number(directLineResult.rows[0].id), deletionReason, {
              auditAction: 'SHAREHOLDER_PAYOUT_MOVED_TO_TRASH_FROM_GUARANTEE_CASH',
              auditResource: 'guarantee_cash',
              auditResourceId: String(id),
              sourceMovementId: id,
            });
          }
        }

        const payoutLineResult = await client.query(
          `SELECT id
           FROM shareholder_payout_lines
           WHERE organization_id = $1
             AND guarantee_cash_movement_id = $2
             AND deleted_at IS NULL
           LIMIT 1
           FOR UPDATE`,
          [this.context.organizationId(), id],
        );
        if (payoutLineResult.rows[0]) {
          return this.trashShareholderPayoutInTransaction(client, Number(payoutLineResult.rows[0].id), deletionReason, {
            auditAction: 'SHAREHOLDER_PAYOUT_MOVED_TO_TRASH_FROM_GUARANTEE_CASH',
            auditResource: 'guarantee_cash',
            auditResourceId: String(id),
            sourceMovementId: id,
          });
        }
      }

      if (movementType === 'GARANTY_TRANSFER') {
        throw new ConflictException('Ce mouvement de garantie doit être géré depuis son module d origine.');
      }

      if (movement.payment_id) {
        return this.trashPaymentInTransaction(client, Number(movement.payment_id), deletionReason, {
          auditAction: 'GUARANTEE_PAYMENT_MOVED_TO_TRASH',
          auditResource: 'guarantee_cash',
          auditResourceId: String(id),
          sourceMovementId: id,
        });
      }

      if (!['GARANTY_REFUND', 'GARANTY_EXPENSE'].includes(movementType)) {
        throw new ConflictException('Ce mouvement de garantie ne peut pas être supprimé depuis cet écran.');
      }

      if (movementType === 'GARANTY_REFUND') {
        await this.softDeleteFinanceRows(client, 'guarantee_cash_movements', 'id', id, deletionReason);
        const leaseGuaranteeId = Number(movement.lease_guarantee_id ?? 0);
        if (leaseGuaranteeId > 0) {
          await this.recalculateLeaseGuaranteeFromActiveRows(client, leaseGuaranteeId);
        }
        await this.writeFinanceTrashAudit(client, 'GUARANTEE_REFUND_MOVED_TO_TRASH', 'guarantee_cash', String(id), {
          reason: deletionReason,
          movement_type: movementType,
          lease_guarantee_id: leaseGuaranteeId || null,
          lease_id: Number(movement.lease_id ?? 0) || null,
          reference: String(movement.reference ?? '').trim() || null,
        });
        return { deleted: true };
      }

      await this.softDeleteFinanceRows(client, 'guarantee_cash_movements', 'id', id, deletionReason);
      const leaseGuaranteeId = Number(movement.lease_guarantee_id ?? 0);
      if (leaseGuaranteeId > 0) {
        await this.recalculateLeaseGuaranteeFromActiveRows(client, leaseGuaranteeId);
      }
      await this.writeFinanceTrashAudit(client, 'GUARANTEE_MOVEMENT_MOVED_TO_TRASH', 'guarantee_cash', String(id), {
        reason: deletionReason,
        movement_type: movementType,
        lease_guarantee_id: leaseGuaranteeId || null,
        lease_id: Number(movement.lease_id ?? 0) || null,
      });
      return { deleted: true };
    });
  }

  async guaranteeCashReport(filters: Record<string, unknown> = {}) {
    const [overview, movements] = await Promise.all([
      this.guaranteeCashOverview(filters),
      this.guaranteeCashMovements(filters),
    ]);
    return { overview, movements };
  }

  async syndicCashOverview(filters: Record<string, unknown> = {}) {
    await this.ensureSyndicCashSchema();
    const { where, values } = this.syndicCashWhere(filters);
    const { rows } = await this.db.query(
      `SELECT
         COALESCE(SUM(CASE WHEN scm.type = 'IN' THEN scm.equivalent_usd ELSE -scm.equivalent_usd END), 0)::FLOAT AS balance_usd,
         COALESCE(SUM(CASE WHEN scm.type = 'IN' THEN scm.equivalent_usd ELSE 0 END), 0)::FLOAT AS total_in,
         COALESCE(SUM(CASE WHEN scm.type = 'OUT' THEN scm.equivalent_usd ELSE 0 END), 0)::FLOAT AS total_out,
         COALESCE(SUM(CASE WHEN scm.treasury_location = 'MAIN_CASH' THEN scm.equivalent_usd ELSE 0 END), 0)::FLOAT AS main_cash_total,
         COALESCE(SUM(CASE WHEN scm.treasury_location = 'BANK' THEN scm.equivalent_usd ELSE 0 END), 0)::FLOAT AS bank_total,
         COUNT(*)::INT AS movement_count,
         MAX(scm.movement_date) AS last_movement_date
       FROM syndic_cash_movements scm
       ${where}`,
      values,
    );
    return rows[0] ?? {};
  }

  async syndicCashMovements(filters: Record<string, unknown> = {}) {
    await this.ensureSyndicCashSchema();
    const { where, values } = this.syndicCashWhere(filters);
    const { rows } = await this.db.query(
      `SELECT scm.*,
              i.invoice_number,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS user_name
       FROM syndic_cash_movements scm
       LEFT JOIN invoices i ON i.id = scm.invoice_id AND i.organization_id = scm.organization_id
       LEFT JOIN tenants t ON t.id = scm.tenant_id AND t.organization_id = scm.organization_id
       LEFT JOIN app_users u ON u.id = scm.created_by
       ${where}
       ORDER BY scm.movement_date DESC, scm.id DESC`,
      values,
    );
    return rows;
  }

  async syndicCashReport(filters: Record<string, unknown> = {}) {
    const [overview, movements] = await Promise.all([
      this.syndicCashOverview(filters),
      this.syndicCashMovements(filters),
    ]);
    return { overview, movements };
  }

  async bankDashboard(filters: Record<string, unknown> = {}) {
    await this.ensureBankSchema();
    const period = this.normalizeBankPeriod(filters);
    const accountValues: unknown[] = [this.context.organizationId()];
    const accountClauses = ['ba.organization_id = $1', 'ba.deleted_at IS NULL'];
    if (filters.bank_name) {
      accountValues.push(`%${String(filters.bank_name).trim().toLowerCase()}%`);
      accountClauses.push(`LOWER(ba.bank_name) LIKE $${accountValues.length}`);
    }
    if (filters.currency) {
      accountValues.push(String(filters.currency).trim().toUpperCase());
      accountClauses.push(`ba.currency = $${accountValues.length}`);
    }
    if (filters.status) {
      accountValues.push(String(filters.status).trim().toUpperCase());
      accountClauses.push(`ba.status = $${accountValues.length}`);
    }

    const transactionsValues: unknown[] = [this.context.organizationId(), period.start, period.end];
    const transactionsClauses = [
      'bt.organization_id = $1',
      'bt.status = \'VALIDATED\'',
      'bt.transaction_date >= $2',
      'bt.transaction_date <= $3',
    ];
    if (filters.bank_account_id) {
      transactionsValues.push(Number(filters.bank_account_id));
      transactionsClauses.push(`bt.bank_account_id = $${transactionsValues.length}`);
    }
    if (filters.currency) {
      transactionsValues.push(String(filters.currency).trim().toUpperCase());
      transactionsClauses.push(`bt.currency = $${transactionsValues.length}`);
    }

    const [balancesResult, flowsResult, activeCountResult] = await Promise.all([
      this.db.query(
        `SELECT ba.currency,
                COALESCE(SUM(COALESCE(tx.balance, 0)), 0)::NUMERIC(14,2) AS total_balance
         FROM bank_accounts ba
         LEFT JOIN (
           SELECT bank_account_id,
                  SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END)::NUMERIC(14,2) AS balance
           FROM bank_transactions
           WHERE organization_id = $1
             AND status = 'VALIDATED'
           GROUP BY bank_account_id
         ) tx ON tx.bank_account_id = ba.id
         WHERE ${accountClauses.join(' AND ')}
         GROUP BY ba.currency`,
        accountValues,
      ),
      this.db.query(
        `SELECT bt.currency,
                COALESCE(SUM(CASE WHEN bt.direction = 'IN' THEN bt.amount ELSE 0 END), 0)::NUMERIC(14,2) AS total_in,
                COALESCE(SUM(CASE WHEN bt.direction = 'OUT' THEN bt.amount ELSE 0 END), 0)::NUMERIC(14,2) AS total_out
         FROM bank_transactions bt
         JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.organization_id = bt.organization_id
         WHERE ${transactionsClauses.join(' AND ')}
         GROUP BY bt.currency`,
        transactionsValues,
      ),
      this.db.query(
        `SELECT COUNT(*)::INT AS active_count
         FROM bank_accounts ba
         WHERE ${accountClauses.join(' AND ')}
           AND ba.status = 'ACTIVE'`,
        accountValues,
      ),
    ]);

    const byCurrency = Object.fromEntries(
      balancesResult.rows.map((row) => [String(row.currency), Number(row.total_balance ?? 0)]),
    ) as Record<string, number>;
    const flowsByCurrency = Object.fromEntries(
      flowsResult.rows.map((row) => [
        String(row.currency),
        {
          total_in: Number(row.total_in ?? 0),
          total_out: Number(row.total_out ?? 0),
        },
      ]),
    ) as Record<string, { total_in: number; total_out: number }>;

    return {
      period,
      totals: {
        usd: Number(byCurrency.USD ?? 0),
        cdf: Number(byCurrency.CDF ?? 0),
        period_in_usd: Number(flowsByCurrency.USD?.total_in ?? 0),
        period_in_cdf: Number(flowsByCurrency.CDF?.total_in ?? 0),
        period_out_usd: Number(flowsByCurrency.USD?.total_out ?? 0),
        period_out_cdf: Number(flowsByCurrency.CDF?.total_out ?? 0),
        active_accounts: Number(activeCountResult.rows[0]?.active_count ?? 0),
      },
    };
  }

  async bankAccounts(filters: Record<string, unknown> = {}) {
    await this.ensureBankSchema();
    const values: unknown[] = [this.context.organizationId()];
    const clauses = ['ba.organization_id = $1', 'ba.deleted_at IS NULL'];
    if (filters.search) {
      values.push(`%${String(filters.search).trim().toLowerCase()}%`);
      clauses.push(`(
        LOWER(COALESCE(ba.bank_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(ba.account_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(ba.account_number, '')) LIKE $${values.length}
      )`);
    }
    if (filters.bank_name) {
      values.push(`%${String(filters.bank_name).trim().toLowerCase()}%`);
      clauses.push(`LOWER(ba.bank_name) LIKE $${values.length}`);
    }
    if (filters.currency) {
      values.push(String(filters.currency).trim().toUpperCase());
      clauses.push(`ba.currency = $${values.length}`);
    }
    if (filters.status) {
      values.push(String(filters.status).trim().toUpperCase());
      clauses.push(`ba.status = $${values.length}`);
    }

    const { rows } = await this.db.query(
      `SELECT ba.*,
              COALESCE(tx.total_in, 0)::NUMERIC(14,2) AS total_in,
              COALESCE(tx.total_out, 0)::NUMERIC(14,2) AS total_out,
              COALESCE(tx.current_balance, 0)::NUMERIC(14,2) AS current_balance,
              COALESCE(tx.transaction_count, 0)::INT AS transaction_count,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name
       FROM bank_accounts ba
       LEFT JOIN (
         SELECT bt.bank_account_id,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE 0 END) AS total_in,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'OUT' THEN bt.amount ELSE 0 END) AS total_out,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE -bt.amount END) AS current_balance,
                COUNT(*) FILTER (WHERE bt.status = 'VALIDATED') AS transaction_count
         FROM bank_transactions bt
         WHERE bt.organization_id = $1
         GROUP BY bt.bank_account_id
       ) tx ON tx.bank_account_id = ba.id
       LEFT JOIN app_users u ON u.id = ba.created_by
       WHERE ${clauses.join(' AND ')}
       ORDER BY ba.bank_name ASC, ba.account_name ASC, ba.id DESC`,
      values,
    );
    return rows;
  }

  async bankAccount(id: number) {
    await this.ensureBankSchema();
    const { rows } = await this.db.query(
      `SELECT ba.*,
              COALESCE(tx.total_in, 0)::NUMERIC(14,2) AS total_in,
              COALESCE(tx.total_out, 0)::NUMERIC(14,2) AS total_out,
              COALESCE(tx.current_balance, 0)::NUMERIC(14,2) AS current_balance,
              COALESCE(tx.transaction_count, 0)::INT AS transaction_count,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name
       FROM bank_accounts ba
       LEFT JOIN (
         SELECT bt.bank_account_id,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE 0 END) AS total_in,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'OUT' THEN bt.amount ELSE 0 END) AS total_out,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE -bt.amount END) AS current_balance,
                COUNT(*) FILTER (WHERE bt.status = 'VALIDATED') AS transaction_count
         FROM bank_transactions bt
         WHERE bt.organization_id = $1
         GROUP BY bt.bank_account_id
       ) tx ON tx.bank_account_id = ba.id
       LEFT JOIN app_users u ON u.id = ba.created_by
       WHERE ba.organization_id = $1
         AND ba.id = $2
         AND ba.deleted_at IS NULL`,
      [this.context.organizationId(), id],
    );
    return requireRow(rows[0], 'Bank account');
  }

  async createBankAccount(body: Record<string, unknown>) {
    await this.ensureBankSchema();
    const payload = this.normalizeBankAccountCreatePayload(body);
    const createdId = await this.db.transaction(async (client) => {
      try {
        const inserted = await client.query(
          `INSERT INTO bank_accounts
            (organization_id, bank_name, account_name, account_number, account_type, currency, opening_balance, status, notes, created_by)
           VALUES
            ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            this.context.organizationId(),
            payload.bank_name,
            payload.account_name,
            payload.account_number,
            payload.account_type,
            payload.currency,
            payload.opening_balance,
            payload.status,
            payload.notes,
            this.context.userId() ?? null,
          ],
        );
        const account = requireRow(inserted.rows[0], 'Bank account');
        let openingTransactionId: number | null = null;
        if (payload.opening_balance > 0) {
          const transactionNumber = await this.nextBankTransactionNumber(client);
          const openingTransaction = await client.query(
            `INSERT INTO bank_transactions
              (organization_id, bank_account_id, transaction_number, transaction_date, direction, transaction_type, amount, currency,
               reference, description, counterparty_name, source_module, source_entity_type, source_entity_id, status, reversal_of_id,
               idempotency_key, created_by)
             VALUES
              ($1, $2, $3, $4, 'IN', 'OPENING_BALANCE', $5, $6,
               $7, $8, NULL, 'BANK', 'BANK_ACCOUNT', $2, 'VALIDATED', NULL,
               $9, $10)
             RETURNING id`,
            [
              this.context.organizationId(),
              account.id,
              transactionNumber,
              payload.opening_date,
              payload.opening_balance,
              payload.currency,
              `OPEN-${account.id}`,
              'Solde initial du compte bancaire.',
              `bank-opening-balance:${this.context.organizationId()}:${account.id}`,
              this.context.userId() ?? null,
            ],
          );
          openingTransactionId = Number(openingTransaction.rows[0]?.id ?? 0) || null;
        }

        await client.query(
          `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
           VALUES ($1, $2, 'BANK_ACCOUNT_CREATED', 'bank_accounts', $3, 'POST', '/api/bank-accounts', 201, $4::JSONB)`,
          [
            this.context.organizationId(),
            this.context.userId() ?? null,
            String(account.id),
            JSON.stringify({
              bank_account_id: account.id,
              bank_name: account.bank_name,
              account_name: account.account_name,
              account_number: account.account_number,
              currency: account.currency,
              status: account.status,
              opening_balance: Number(account.opening_balance ?? 0),
              opening_transaction_id: openingTransactionId,
            }),
          ],
        );
        return Number(account.id);
      } catch (error: any) {
        if (error?.code === '23505') {
          throw new ConflictException('Un compte bancaire identique existe déjà pour cette organisation et cette devise.');
        }
        throw error;
      }
    });
    return this.bankAccount(createdId);
  }

  async updateBankAccount(id: number, body: Record<string, unknown>) {
    await this.ensureBankSchema();
    const current = await this.bankAccount(id);
    if (body.currency !== undefined || body.opening_balance !== undefined || body.organization_id !== undefined || body.created_by !== undefined || body.created_at !== undefined) {
      throw new BadRequestException('Les champs devise, solde initial et métadonnées de création ne sont pas modifiables.');
    }
    const payload = this.normalizeBankAccountUpdatePayload(body);
    const keys = Object.keys(payload);
    if (!keys.length) {
      throw new BadRequestException('Aucune donnée de mise à jour fournie.');
    }
    const statusValue = String(payload.status ?? current.status).toUpperCase();
    const assignments = keys.map((key, index) => `${key} = $${index + 2}`);
    const statusParamIndex = keys.length + 2;
    const idParamIndex = keys.length + 3;
    assignments.push(`archived_at = CASE WHEN $${statusParamIndex}::VARCHAR(20) = 'ARCHIVED' THEN COALESCE(archived_at, NOW()) ELSE NULL END`);
    assignments.push('updated_at = NOW()');
    try {
      const { rows } = await this.db.query(
        `UPDATE bank_accounts
         SET ${assignments.join(', ')}
         WHERE organization_id = $1
           AND id = $${idParamIndex}
           AND deleted_at IS NULL
         RETURNING *`,
        [
          this.context.organizationId(),
          ...keys.map((key) => (payload as Record<string, unknown>)[key]),
          statusValue,
          id,
        ],
      );
      const updated = requireRow(rows[0], 'Bank account');
      const action = String(updated.status) === 'ARCHIVED' && String(current.status) !== 'ARCHIVED'
        ? 'BANK_ACCOUNT_ARCHIVED'
        : 'BANK_ACCOUNT_UPDATED';
      await this.db.query(
        `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
         VALUES ($1, $2, $3, 'bank_accounts', $4, 'PATCH', $5, 200, $6::JSONB)`,
        [
          this.context.organizationId(),
          this.context.userId() ?? null,
          action,
          String(updated.id),
          `/api/bank-accounts/${updated.id}`,
          JSON.stringify({
            bank_account_id: updated.id,
            bank_name: updated.bank_name,
            account_name: updated.account_name,
            currency: updated.currency,
            previous: {
              bank_name: current.bank_name,
              account_name: current.account_name,
              account_number: current.account_number,
              account_type: current.account_type,
              notes: current.notes,
              status: current.status,
            },
            next: {
              bank_name: updated.bank_name,
              account_name: updated.account_name,
              account_number: updated.account_number,
              account_type: updated.account_type,
              notes: updated.notes,
              status: updated.status,
            },
          }),
        ],
      );
      return this.bankAccount(Number(updated.id));
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException('Un compte bancaire identique existe déjà pour cette organisation et cette devise.');
      }
      throw error;
    }
  }

  async bankTransactions(filters: Record<string, unknown> = {}) {
    await this.ensureBankSchema();
    const hasTreasuryTransfers = await this.tableExists('treasury_transfers');
    const treasurySelect = hasTreasuryTransfers
      ? `,
              tt.id AS source_treasury_transfer_id,
              tt.transfer_number AS source_treasury_transfer_number,`
      : `,
              NULL::INT AS source_treasury_transfer_id,
              NULL::VARCHAR AS source_treasury_transfer_number,`;
    const treasuryJoin = hasTreasuryTransfers
      ? `
       LEFT JOIN treasury_transfers tt ON tt.id = bt.source_entity_id
         AND bt.source_module = 'TREASURY_TRANSFERS'
         AND bt.source_entity_type = 'TREASURY_TRANSFER'
         AND tt.organization_id = bt.organization_id`
      : '';
    const values: unknown[] = [this.context.organizationId()];
    const clauses = ['bt.organization_id = $1'];
    if (filters.bank_account_id) {
      values.push(Number(filters.bank_account_id));
      clauses.push(`bt.bank_account_id = $${values.length}`);
    }
    if (filters.currency) {
      values.push(String(filters.currency).trim().toUpperCase());
      clauses.push(`bt.currency = $${values.length}`);
    }
    if (filters.direction) {
      values.push(String(filters.direction).trim().toUpperCase());
      clauses.push(`bt.direction = $${values.length}`);
    }
    if (filters.transaction_type) {
      values.push(String(filters.transaction_type).trim().toUpperCase());
      clauses.push(`bt.transaction_type = $${values.length}`);
    }
    if (filters.source_module) {
      values.push(String(filters.source_module).trim().toUpperCase());
      clauses.push(`UPPER(COALESCE(bt.source_module, '')) = $${values.length}`);
    }
    if (filters.status) {
      values.push(String(filters.status).trim().toUpperCase());
      clauses.push(`bt.status = $${values.length}`);
    }
    if (filters.start) {
      values.push(this.normalizeLeasePayloadDate(filters.start, 'start'));
      clauses.push(`bt.transaction_date >= $${values.length}`);
    }
    if (filters.end) {
      values.push(this.normalizeLeasePayloadDate(filters.end, 'end'));
      clauses.push(`bt.transaction_date <= $${values.length}`);
    }
    if (filters.bank_name) {
      values.push(`%${String(filters.bank_name).trim().toLowerCase()}%`);
      clauses.push(`LOWER(COALESCE(ba.bank_name, '')) LIKE $${values.length}`);
    }
    if (filters.reference) {
      values.push(`%${String(filters.reference).trim().toLowerCase()}%`);
      clauses.push(`LOWER(COALESCE(bt.reference, '')) LIKE $${values.length}`);
    }
    if (filters.search) {
      values.push(`%${String(filters.search).trim().toLowerCase()}%`);
      clauses.push(`(
        LOWER(COALESCE(bt.transaction_number, '')) LIKE $${values.length}
        OR LOWER(COALESCE(ba.bank_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(ba.account_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(bt.reference, '')) LIKE $${values.length}
        OR LOWER(COALESCE(bt.description, '')) LIKE $${values.length}
        OR LOWER(COALESCE(bt.counterparty_name, '')) LIKE $${values.length}
          OR LOWER(COALESCE(bp.receipt_number, '')) LIKE $${values.length}
          OR LOWER(COALESCE(tcp.receipt_number, '')) LIKE $${values.length}
          OR LOWER(COALESCE(splr.receipt_number, '')) LIKE $${values.length}
        OR LOWER(COALESCE(spb.reference, '')) LIKE $${values.length}
        OR LOWER(COALESCE(sh.display_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(bi.invoice_number, '')) LIKE $${values.length}
        OR LOWER(COALESCE(ten.company_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(ten.first_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(ten.last_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(tten.company_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(tten.first_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(tten.last_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(tcred.reference, '')) LIKE $${values.length}
      )`);
    }
    const { rows } = await this.db.query(
      `SELECT bt.*,
              ba.bank_name,
              ba.account_name,
              ba.account_number,
              ba.account_type,
              CASE WHEN bt.direction = 'IN' THEN bt.amount ELSE 0 END AS entry_amount,
              CASE WHEN bt.direction = 'OUT' THEN bt.amount ELSE 0 END AS exit_amount,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name,
              COALESCE(bp.id, tcp.id) AS source_payment_id,
              COALESCE(bp.receipt_number, tcp.receipt_number) AS source_payment_receipt_number,
              bg.id AS source_guarantee_id,
              tcred.id AS source_tenant_credit_id,
              COALESCE(tcp.receipt_number, bp.receipt_number) AS source_tenant_credit_receipt_number,
              splr.id AS source_shareholder_payout_line_id,
              splr.receipt_number AS source_shareholder_payout_receipt_number,
              spb.id AS source_shareholder_payout_batch_id,
              spb.reference AS source_shareholder_payout_batch_reference,
              sh.id AS source_shareholder_id,
              sh.display_name AS source_shareholder_name,
              COALESCE(bl.id, rbl.id, tcl.id) AS source_lease_id,
              COALESCE(bl.lease_number, rbl.lease_number, tcl.lease_number) AS source_lease_number,
              bi.id AS source_invoice_id,
              bi.invoice_number AS source_invoice_number
              ${treasurySelect}
              COALESCE(bu.id, rbu.id, tcu.id) AS source_unit_id,
              COALESCE(bu.number, rbu.number, tcu.number) AS source_unit_number,
              COALESCE(ten.id, rten.id, tten.id) AS source_tenant_id,
              COALESCE(
                CASE WHEN ten.tenant_type = 'COMPANY' THEN COALESCE(ten.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(ten.first_name, ''), ' ', COALESCE(ten.last_name, ''), ' ', COALESCE(ten.post_name, '')))
                END,
                CASE WHEN rten.tenant_type = 'COMPANY' THEN COALESCE(rten.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(rten.first_name, ''), ' ', COALESCE(rten.last_name, ''), ' ', COALESCE(rten.post_name, '')))
                END,
                CASE WHEN tten.tenant_type = 'COMPANY' THEN COALESCE(tten.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(tten.first_name, ''), ' ', COALESCE(tten.last_name, ''), ' ', COALESCE(tten.post_name, '')))
                END
              ) AS source_tenant_name
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.organization_id = bt.organization_id
       LEFT JOIN app_users u ON u.id = bt.created_by
       LEFT JOIN payments bp ON bp.id = bt.source_entity_id
         AND bt.source_module IN ('PAYMENTS', 'GUARANTEES')
         AND bp.organization_id = bt.organization_id
         AND bp.deleted_at IS NULL
       LEFT JOIN tenant_credits tcred ON tcred.id = bt.source_entity_id
         AND bt.source_module = 'TENANT_CREDITS'
         AND bt.source_entity_type = 'TENANT_CREDIT'
         AND tcred.organization_id = bt.organization_id
         AND tcred.deleted_at IS NULL
       LEFT JOIN shareholder_payout_lines splr ON splr.id = bt.source_entity_id
         AND bt.source_module = 'SHAREHOLDER_PAYOUTS'
         AND bt.source_entity_type = 'SHAREHOLDER_PAYOUT_LINE'
         AND splr.organization_id = bt.organization_id
       LEFT JOIN shareholder_payout_batches spb ON spb.id = splr.batch_id AND spb.organization_id = splr.organization_id
       LEFT JOIN shareholders sh ON sh.id = splr.shareholder_id AND sh.organization_id = splr.organization_id
       LEFT JOIN payments tcp ON tcp.id = tcred.source_payment_id
         AND tcp.organization_id = tcred.organization_id
         AND tcp.deleted_at IS NULL
       LEFT JOIN invoices bi ON bi.id = bp.invoice_id AND bi.organization_id = bp.organization_id AND bi.deleted_at IS NULL
       LEFT JOIN lease_guarantees bg ON bg.id = bp.lease_guarantee_id AND bg.organization_id = bp.organization_id AND bg.deleted_at IS NULL
       LEFT JOIN leases bl ON bl.id = COALESCE(bi.lease_id, bg.lease_id) AND bl.organization_id = bt.organization_id AND bl.deleted_at IS NULL
       LEFT JOIN units bu ON bu.id = COALESCE(bi.unit_id, bl.unit_id) AND bu.organization_id = bt.organization_id AND bu.deleted_at IS NULL
       LEFT JOIN tenants ten ON ten.id = COALESCE(bi.tenant_id, bl.tenant_id) AND ten.organization_id = bt.organization_id AND ten.deleted_at IS NULL
       LEFT JOIN leases rbl ON rbl.id = bt.source_entity_id
         AND bt.source_module = 'GUARANTEES'
         AND bt.source_entity_type = 'GUARANTEE_REFUND'
         AND rbl.organization_id = bt.organization_id
         AND rbl.deleted_at IS NULL
       LEFT JOIN units rbu ON rbu.id = rbl.unit_id AND rbu.organization_id = bt.organization_id AND rbu.deleted_at IS NULL
       LEFT JOIN tenants rten ON rten.id = rbl.tenant_id AND rten.organization_id = bt.organization_id AND rten.deleted_at IS NULL
       LEFT JOIN leases tcl ON tcl.id = tcred.lease_id AND tcl.organization_id = bt.organization_id AND tcl.deleted_at IS NULL
       LEFT JOIN units tcu ON tcu.id = tcl.unit_id AND tcu.organization_id = bt.organization_id AND tcu.deleted_at IS NULL
       LEFT JOIN tenants tten ON tten.id = tcred.tenant_id AND tten.organization_id = bt.organization_id AND tten.deleted_at IS NULL
       ${treasuryJoin}
       WHERE ${clauses.join(' AND ')}
       ORDER BY bt.transaction_date DESC, bt.id DESC`,
      values,
    );
    return rows;
  }

  async bankTransaction(id: number) {
    await this.ensureBankSchema();
    const hasTreasuryTransfers = await this.tableExists('treasury_transfers');
    const treasurySelect = hasTreasuryTransfers
      ? `,
              tt.id AS source_treasury_transfer_id,
              tt.transfer_number AS source_treasury_transfer_number,`
      : `,
              NULL::INT AS source_treasury_transfer_id,
              NULL::VARCHAR AS source_treasury_transfer_number,`;
    const treasuryJoin = hasTreasuryTransfers
      ? `
       LEFT JOIN treasury_transfers tt ON tt.id = bt.source_entity_id
         AND bt.source_module = 'TREASURY_TRANSFERS'
         AND bt.source_entity_type = 'TREASURY_TRANSFER'
         AND tt.organization_id = bt.organization_id`
      : '';
    const { rows } = await this.db.query(
      `SELECT bt.*,
              ba.bank_name,
              ba.account_name,
              ba.account_number,
              ba.account_type,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name,
              COALESCE(bp.id, tcp.id) AS source_payment_id,
              COALESCE(bp.receipt_number, tcp.receipt_number) AS source_payment_receipt_number,
              bg.id AS source_guarantee_id,
              tcred.id AS source_tenant_credit_id,
              COALESCE(tcp.receipt_number, bp.receipt_number) AS source_tenant_credit_receipt_number,
              splr.id AS source_shareholder_payout_line_id,
              splr.receipt_number AS source_shareholder_payout_receipt_number,
              spb.id AS source_shareholder_payout_batch_id,
              spb.reference AS source_shareholder_payout_batch_reference,
              sh.id AS source_shareholder_id,
              sh.display_name AS source_shareholder_name,
              COALESCE(bl.id, rbl.id, tcl.id) AS source_lease_id,
              COALESCE(bl.lease_number, rbl.lease_number, tcl.lease_number) AS source_lease_number,
              bi.id AS source_invoice_id,
              bi.invoice_number AS source_invoice_number
              ${treasurySelect}
              COALESCE(bu.id, rbu.id, tcu.id) AS source_unit_id,
              COALESCE(bu.number, rbu.number, tcu.number) AS source_unit_number,
              COALESCE(ten.id, rten.id, tten.id) AS source_tenant_id,
              COALESCE(
                CASE WHEN ten.tenant_type = 'COMPANY' THEN COALESCE(ten.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(ten.first_name, ''), ' ', COALESCE(ten.last_name, ''), ' ', COALESCE(ten.post_name, '')))
                END,
                CASE WHEN rten.tenant_type = 'COMPANY' THEN COALESCE(rten.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(rten.first_name, ''), ' ', COALESCE(rten.last_name, ''), ' ', COALESCE(rten.post_name, '')))
                END,
                CASE WHEN tten.tenant_type = 'COMPANY' THEN COALESCE(tten.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(tten.first_name, ''), ' ', COALESCE(tten.last_name, ''), ' ', COALESCE(tten.post_name, '')))
                END
              ) AS source_tenant_name
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.organization_id = bt.organization_id
       LEFT JOIN app_users u ON u.id = bt.created_by
       LEFT JOIN payments bp ON bp.id = bt.source_entity_id
         AND bt.source_module IN ('PAYMENTS', 'GUARANTEES')
         AND bp.organization_id = bt.organization_id
         AND bp.deleted_at IS NULL
       LEFT JOIN tenant_credits tcred ON tcred.id = bt.source_entity_id
         AND bt.source_module = 'TENANT_CREDITS'
         AND bt.source_entity_type = 'TENANT_CREDIT'
         AND tcred.organization_id = bt.organization_id
         AND tcred.deleted_at IS NULL
       LEFT JOIN shareholder_payout_lines splr ON splr.id = bt.source_entity_id
         AND bt.source_module = 'SHAREHOLDER_PAYOUTS'
         AND bt.source_entity_type = 'SHAREHOLDER_PAYOUT_LINE'
         AND splr.organization_id = bt.organization_id
       LEFT JOIN shareholder_payout_batches spb ON spb.id = splr.batch_id AND spb.organization_id = splr.organization_id
       LEFT JOIN shareholders sh ON sh.id = splr.shareholder_id AND sh.organization_id = splr.organization_id
       LEFT JOIN payments tcp ON tcp.id = tcred.source_payment_id
         AND tcp.organization_id = tcred.organization_id
         AND tcp.deleted_at IS NULL
       LEFT JOIN invoices bi ON bi.id = bp.invoice_id AND bi.organization_id = bp.organization_id AND bi.deleted_at IS NULL
       LEFT JOIN lease_guarantees bg ON bg.id = bp.lease_guarantee_id AND bg.organization_id = bp.organization_id AND bg.deleted_at IS NULL
       LEFT JOIN leases bl ON bl.id = COALESCE(bi.lease_id, bg.lease_id) AND bl.organization_id = bt.organization_id AND bl.deleted_at IS NULL
       LEFT JOIN units bu ON bu.id = COALESCE(bi.unit_id, bl.unit_id) AND bu.organization_id = bt.organization_id AND bu.deleted_at IS NULL
       LEFT JOIN tenants ten ON ten.id = COALESCE(bi.tenant_id, bl.tenant_id) AND ten.organization_id = bt.organization_id AND ten.deleted_at IS NULL
       LEFT JOIN leases rbl ON rbl.id = bt.source_entity_id
         AND bt.source_module = 'GUARANTEES'
         AND bt.source_entity_type = 'GUARANTEE_REFUND'
         AND rbl.organization_id = bt.organization_id
         AND rbl.deleted_at IS NULL
       LEFT JOIN units rbu ON rbu.id = rbl.unit_id AND rbu.organization_id = bt.organization_id AND rbu.deleted_at IS NULL
       LEFT JOIN tenants rten ON rten.id = rbl.tenant_id AND rten.organization_id = bt.organization_id AND rten.deleted_at IS NULL
       LEFT JOIN leases tcl ON tcl.id = tcred.lease_id AND tcl.organization_id = bt.organization_id AND tcl.deleted_at IS NULL
       LEFT JOIN units tcu ON tcu.id = tcl.unit_id AND tcu.organization_id = bt.organization_id AND tcu.deleted_at IS NULL
       LEFT JOIN tenants tten ON tten.id = tcred.tenant_id AND tten.organization_id = bt.organization_id AND tten.deleted_at IS NULL
       ${treasuryJoin}
       WHERE bt.organization_id = $1
         AND bt.id = $2`,
      [this.context.organizationId(), id],
    );
    return requireRow(rows[0], 'Bank transaction');
  }

  async treasuryTransferFormData(sourceRegister: 'MAIN_CASH' | 'BANK') {
    await this.ensureBankSchema();
    await this.ensureTreasuryTransferSchema();
    const [bankAccounts, cashBalances, cashSessionResult] = await Promise.all([
      this.shareholderBankAccounts(),
      this.treasuryCashBalances(),
      this.db.query(
        `SELECT id, status, opened_at, opening_balance
         FROM cash_sessions
         WHERE organization_id = $1
           AND status = 'OPEN'
           AND deleted_at IS NULL
         ORDER BY opened_at DESC
         LIMIT 1`,
        [this.context.organizationId()],
      ),
    ]);
    const transferTypes: Array<{ value: string; label: string }> = [];
    if (this.hasPermission('treasury_transfers.from_cash')) {
      transferTypes.push({ value: 'CASH_TO_BANK', label: 'Dépôt en banque' });
    }
    if (this.hasPermission('treasury_transfers.from_bank')) {
      transferTypes.push({ value: 'BANK_TO_CASH', label: 'Retrait bancaire vers caisse' });
    }
    if (sourceRegister === 'BANK' && this.hasPermission('treasury_transfers.bank_to_bank')) {
      transferTypes.push({ value: 'BANK_TO_BANK', label: 'Virement entre comptes' });
    }
    const cashDestinations: Array<{ value: string; label: string }> = [
      { value: 'MAIN_CASH', label: this.treasurySupportLabel({ supportType: 'MAIN_CASH' }) },
    ];
    if (sourceRegister === 'BANK' && await this.supportsGuaranteeCashTreasuryTransfer()) {
      cashDestinations.push({ value: 'GUARANTEE_CASH', label: this.treasurySupportLabel({ supportType: 'GUARANTEE_CASH' }) });
    }
    return {
      source_register: sourceRegister,
      transfer_types: transferTypes,
      cash_destinations: cashDestinations,
      payment_methods: [
        { value: 'BANK_TRANSFER', label: 'Virement bancaire' },
        { value: 'CASH', label: 'Espèces' },
        { value: 'CHEQUE', label: 'Chèque' },
        { value: 'OTHER', label: 'Autre' },
      ],
      cash_session: cashSessionResult.rows[0] ?? null,
      cash_balances: cashBalances,
      bank_accounts: bankAccounts,
    };
  }

  async createTreasuryTransfer(sourceRegister: 'MAIN_CASH' | 'BANK', body: Record<string, unknown>) {
    await this.ensureBankSchema();
    await this.ensureTreasuryTransferSchema();
    const payload = this.normalizeTreasuryTransferPayload(sourceRegister, body);
    this.assertTreasuryTransferPermission(payload.transferType);
    return this.db.transaction(async (client) => this.createTreasuryTransferInTransaction(client, sourceRegister, payload));
  }

  async treasuryTransfer(id: number) {
    return this.treasuryTransferByExecutor(this.db, id);
  }

  private async treasuryTransferByExecutor(
    executor: Pick<DatabaseService, 'query'> | PoolClient,
    id: number,
  ) {
    await this.ensureTreasuryTransferSchema();
    const runner = executor as { query: <T = any>(text: string, params?: unknown[]) => Promise<{ rows: T[] }> };
    const { rows } = await runner.query(
      `SELECT tt.*,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name,
              src_ba.bank_name AS source_bank_name,
              src_ba.account_name AS source_bank_account_name,
              src_ba.account_number AS source_bank_account_number,
              dst_ba.bank_name AS destination_bank_name,
              dst_ba.account_name AS destination_bank_account_name,
              dst_ba.account_number AS destination_bank_account_number,
              src_cm.piece_number AS source_cash_piece_number,
              src_cm.movement_date AS source_cash_movement_date,
              dst_cm.piece_number AS destination_cash_piece_number,
              dst_cm.movement_date AS destination_cash_movement_date,
              src_bt.transaction_number AS source_bank_transaction_number,
              src_bt.transaction_date AS source_bank_transaction_date,
              dst_bt.transaction_number AS destination_bank_transaction_number,
              dst_bt.transaction_date AS destination_bank_transaction_date
       FROM treasury_transfers tt
       LEFT JOIN app_users u ON u.id = tt.created_by
       LEFT JOIN bank_accounts src_ba ON src_ba.id = tt.source_bank_account_id AND src_ba.organization_id = tt.organization_id
       LEFT JOIN bank_accounts dst_ba ON dst_ba.id = tt.destination_bank_account_id AND dst_ba.organization_id = tt.organization_id
       LEFT JOIN cash_movements src_cm ON src_cm.id = tt.source_cash_movement_id AND src_cm.organization_id = tt.organization_id AND src_cm.deleted_at IS NULL
       LEFT JOIN cash_movements dst_cm ON dst_cm.id = tt.destination_cash_movement_id AND dst_cm.organization_id = tt.organization_id AND dst_cm.deleted_at IS NULL
       LEFT JOIN bank_transactions src_bt ON src_bt.id = tt.source_bank_transaction_id AND src_bt.organization_id = tt.organization_id
       LEFT JOIN bank_transactions dst_bt ON dst_bt.id = tt.destination_bank_transaction_id AND dst_bt.organization_id = tt.organization_id
       WHERE tt.organization_id = $1
         AND tt.id = $2`,
      [this.context.organizationId(), id],
    );
    const transfer = requireRow(rows[0], 'Treasury transfer');
    return {
      ...transfer,
      source_label: this.treasurySupportLabel({
        supportType: String(transfer.source_type),
        bankName: transfer.source_bank_name,
        accountName: transfer.source_bank_account_name,
      }),
      destination_label: this.treasurySupportLabel({
        supportType: String(transfer.destination_type),
        bankName: transfer.destination_bank_name,
        accountName: transfer.destination_bank_account_name,
      }),
    };
  }

  private async ensureBankSchema() {
    if (!(await this.tableExists('bank_accounts')) || !(await this.tableExists('bank_transactions'))) {
      throw new BadRequestException('Le module Banque n’est pas encore configuré.');
    }
  }

  private async ensureTreasuryTransferSchema() {
    if (!(await this.tableExists('treasury_transfers'))) {
      throw new ServiceUnavailableException(
        'Le module des transferts internes n’est pas disponible. Appliquez la migration 20260723_bank_treasury_transfers.sql.',
      );
    }
  }

  private async supportsGuaranteeCashTreasuryTransfer() {
    return (await this.tableExists('guarantee_cash_movements'))
      && (await this.columnExists('treasury_transfers', 'destination_guarantee_cash_movement_id'));
  }

  private normalizeBankPeriod(filters: Record<string, unknown>) {
    const now = new Date();
    const start = filters.start
      ? (this.normalizeLeasePayloadDate(filters.start, 'start', true) ?? this.localDateString(new Date(now.getFullYear(), now.getMonth(), 1)))
      : this.localDateString(new Date(now.getFullYear(), now.getMonth(), 1));
    const end = filters.end
      ? (this.normalizeLeasePayloadDate(filters.end, 'end', true) ?? this.localDateString(new Date(now.getFullYear(), now.getMonth() + 1, 0)))
      : this.localDateString(new Date(now.getFullYear(), now.getMonth() + 1, 0));
    if (start > end) {
      throw new BadRequestException('La période bancaire est invalide.');
    }
    return { start, end };
  }

  private normalizeBankAccountCreatePayload(body: Record<string, unknown>) {
    const bankName = String(body.bank_name ?? '').trim();
    const accountName = String(body.account_name ?? '').trim();
    const accountNumber = String(body.account_number ?? '').trim() || null;
    const accountType = String(body.account_type ?? 'CURRENT').trim().toUpperCase();
    const currency = String(body.currency ?? '').trim().toUpperCase();
    const status = String(body.status ?? 'ACTIVE').trim().toUpperCase();
    const openingBalance = body.opening_balance === '' || body.opening_balance == null ? 0 : Number(body.opening_balance);
    const openingDate = this.normalizeLeasePayloadDate(body.opening_date ?? this.localDateString(new Date()), 'opening_date', true);
    if (!bankName) {
      throw new BadRequestException('Le nom de la banque est obligatoire.');
    }
    if (!accountName) {
      throw new BadRequestException('Le nom du compte est obligatoire.');
    }
    if (!['CURRENT', 'SAVINGS', 'ESCROW', 'OTHER'].includes(accountType)) {
      throw new BadRequestException('Type de compte bancaire invalide.');
    }
    if (!['USD', 'CDF'].includes(currency)) {
      throw new BadRequestException('Devise bancaire invalide.');
    }
    if (!['ACTIVE', 'INACTIVE', 'ARCHIVED'].includes(status)) {
      throw new BadRequestException('Statut de compte bancaire invalide.');
    }
    if (!Number.isFinite(openingBalance) || openingBalance < 0) {
      throw new BadRequestException('Le solde initial doit être supérieur ou égal à zéro.');
    }
    return {
      bank_name: bankName,
      account_name: accountName,
      account_number: accountNumber,
      account_type: accountType,
      currency,
      opening_balance: Number(openingBalance.toFixed(2)),
      opening_date: openingDate,
      status,
      notes: String(body.notes ?? '').trim() || null,
    };
  }

  private normalizeBankAccountUpdatePayload(body: Record<string, unknown>) {
    const payload: Record<string, unknown> = {};
    if (body.bank_name !== undefined) {
      const bankName = String(body.bank_name ?? '').trim();
      if (!bankName) throw new BadRequestException('Le nom de la banque est obligatoire.');
      payload.bank_name = bankName;
    }
    if (body.account_name !== undefined) {
      const accountName = String(body.account_name ?? '').trim();
      if (!accountName) throw new BadRequestException('Le nom du compte est obligatoire.');
      payload.account_name = accountName;
    }
    if (body.account_number !== undefined) {
      payload.account_number = String(body.account_number ?? '').trim() || null;
    }
    if (body.account_type !== undefined) {
      const accountType = String(body.account_type ?? '').trim().toUpperCase();
      if (!['CURRENT', 'SAVINGS', 'ESCROW', 'OTHER'].includes(accountType)) {
        throw new BadRequestException('Type de compte bancaire invalide.');
      }
      payload.account_type = accountType;
    }
    if (body.status !== undefined) {
      const status = String(body.status ?? '').trim().toUpperCase();
      if (!['ACTIVE', 'INACTIVE', 'ARCHIVED'].includes(status)) {
        throw new BadRequestException('Statut de compte bancaire invalide.');
      }
      payload.status = status;
    }
    if (body.notes !== undefined) {
      payload.notes = String(body.notes ?? '').trim() || null;
    }
    return payload;
  }

  private normalizeTreasuryTransferPayload(sourceRegister: 'MAIN_CASH' | 'BANK', body: Record<string, unknown>) {
    const transferType = String(body.transfer_type ?? '').trim().toUpperCase();
    if (!['CASH_TO_BANK', 'BANK_TO_CASH', 'BANK_TO_BANK'].includes(transferType)) {
      throw new BadRequestException('Type de transfert interne invalide.');
    }
    if (sourceRegister === 'MAIN_CASH' && transferType === 'BANK_TO_BANK') {
      throw new BadRequestException('Ce type de transfert doit être initié depuis la page Banque.');
    }
    const transferDate = this.normalizeLeasePayloadDate(body.transfer_date ?? this.localDateString(new Date()), 'transfer_date', true);
    if (!transferDate) {
      throw new BadRequestException('La date du transfert est obligatoire.');
    }
    const currency = String(body.currency ?? '').trim().toUpperCase();
    if (!['USD', 'CDF'].includes(currency)) {
      throw new BadRequestException('Devise de transfert invalide.');
    }
    const amount = Number(body.amount ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Le montant du transfert est invalide.');
    }
    const paymentMethod = String(
      body.payment_method
      ?? (transferType === 'BANK_TO_CASH' ? 'CASH' : 'BANK_TRANSFER'),
    ).trim().toUpperCase();
    if (!['BANK_TRANSFER', 'CASH', 'CHEQUE', 'OTHER'].includes(paymentMethod)) {
      throw new BadRequestException('Mode de transfert invalide.');
    }
    const sourceBankAccountId = this.normalizeNullablePositiveInt(body.source_bank_account_id);
    const destinationBankAccountId = this.normalizeNullablePositiveInt(body.destination_bank_account_id);
    if (transferType === 'CASH_TO_BANK' && !destinationBankAccountId) {
      throw new BadRequestException('Le compte bancaire de destination est obligatoire.');
    }
    if (transferType === 'BANK_TO_CASH' && !sourceBankAccountId) {
      throw new BadRequestException('Le compte bancaire source est obligatoire.');
    }
    if (transferType === 'BANK_TO_BANK') {
      if (!sourceBankAccountId || !destinationBankAccountId) {
        throw new BadRequestException('Les comptes bancaires source et destination sont obligatoires.');
      }
      if (sourceBankAccountId === destinationBankAccountId) {
        throw new BadRequestException('Le compte source et le compte destination doivent être différents.');
      }
    }
    const cashDestination = transferType === 'BANK_TO_CASH'
      ? String(body.cash_destination ?? 'MAIN_CASH').trim().toUpperCase()
      : 'MAIN_CASH';
    if (!['MAIN_CASH', 'GUARANTEE_CASH'].includes(cashDestination)) {
      throw new BadRequestException('Caisse de destination invalide.');
    }
    if (cashDestination === 'GUARANTEE_CASH' && sourceRegister !== 'BANK') {
      throw new BadRequestException('Le retrait vers la caisse des garanties doit être initié depuis la page Banque.');
    }
    return {
      transferType: transferType as 'CASH_TO_BANK' | 'BANK_TO_CASH' | 'BANK_TO_BANK',
      cashDestination: cashDestination as 'MAIN_CASH' | 'GUARANTEE_CASH',
      transferDate,
      currency,
      amount: Number(amount.toFixed(2)),
      paymentMethod,
      sourceBankAccountId,
      destinationBankAccountId,
      reference: String(body.reference ?? '').trim() || null,
      description: String(body.description ?? body.reason ?? '').trim() || null,
      notes: String(body.notes ?? '').trim() || null,
      idempotencyKey: String(
        body.idempotency_key
        ?? body.client_request_id
        ?? [
          'TREASURY_TRANSFER',
          this.context.organizationId(),
          this.context.userId() ?? 'anon',
          transferType,
          Date.now(),
        ].join(':'),
      ),
    };
  }

  private async nextBankTransactionNumber(client: PoolClient) {
    const year = new Date().getFullYear();
    const { rows } = await client.query(
      `SELECT COALESCE(MAX((SUBSTRING(transaction_number FROM $1))::INT), 0) + 1 AS value
       FROM bank_transactions
       WHERE organization_id = $2
         AND transaction_number LIKE $3`,
      [`BTR-${year}-([0-9]+)`, this.context.organizationId(), `BTR-${year}-%`],
    );
    return `BTR-${year}-${String(rows[0]?.value ?? 1).padStart(6, '0')}`;
  }

  private async nextTreasuryTransferNumber(client: PoolClient) {
    const year = new Date().getFullYear();
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`treasury-transfer-number-${this.context.organizationId()}`]);
    const { rows } = await client.query(
      `SELECT COALESCE(MAX((SUBSTRING(transfer_number FROM $1))::INT), 0) + 1 AS value
       FROM treasury_transfers
       WHERE organization_id = $2
         AND transfer_number LIKE $3`,
      [`TRF-${year}-([0-9]+)`, this.context.organizationId(), `TRF-${year}-%`],
    );
    return `TRF-${year}-${String(rows[0]?.value ?? 1).padStart(6, '0')}`;
  }

  private localDateString(value: Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private normalizeNullablePositiveInt(value: unknown) {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new BadRequestException('Identifiant de transfert interne invalide.');
    }
    return parsed;
  }

  async shareholders(filters: Record<string, unknown> = {}) {
    await this.ensureShareholderSchema();
    const values: unknown[] = [this.context.organizationId()];
    const clauses = ['s.organization_id = $1', 's.deleted_at IS NULL'];
    if (filters.status) {
      values.push(String(filters.status).toUpperCase());
      clauses.push(`s.status = $${values.length}`);
    }
    if (filters.search) {
      values.push(`%${String(filters.search).trim().toLowerCase()}%`);
      clauses.push(`(
        LOWER(COALESCE(s.display_name, '')) LIKE $${values.length}
        OR LOWER(COALESCE(s.email, '')) LIKE $${values.length}
        OR LOWER(COALESCE(s.phone, '')) LIKE $${values.length}
      )`);
    }
    const { rows } = await this.db.query(
      `SELECT s.*,
              COALESCE(main.total_usd, 0)::NUMERIC(14,2) AS total_received_usd,
              COALESCE(main.total_cdf, 0)::NUMERIC(14,2) AS total_received_cdf,
              COALESCE(main.payout_count, 0)::INT AS payout_count
       FROM shareholders s
         LEFT JOIN (
           SELECT spl.shareholder_id,
                  SUM(CASE WHEN spb.status = 'VALIDATED' AND spl.currency = 'USD' THEN spl.amount ELSE 0 END) AS total_usd,
                  SUM(CASE WHEN spb.status = 'VALIDATED' AND spl.currency = 'CDF' THEN spl.amount ELSE 0 END) AS total_cdf,
                  COUNT(*) FILTER (WHERE spb.status = 'VALIDATED') AS payout_count
           FROM shareholder_payout_lines spl
           JOIN shareholder_payout_batches spb ON spb.id = spl.batch_id AND spb.organization_id = spl.organization_id
           WHERE spl.organization_id = $1
             AND spl.deleted_at IS NULL
             AND spb.deleted_at IS NULL
           GROUP BY spl.shareholder_id
         ) main ON main.shareholder_id = s.id
       WHERE ${clauses.join(' AND ')}
       ORDER BY s.display_name ASC`,
      values,
    );
    return rows;
  }

  async shareholder(id: number) {
    await this.ensureShareholderSchema();
    const { rows } = await this.db.query(
      `SELECT s.*,
              COALESCE(main.total_usd, 0)::NUMERIC(14,2) AS total_received_usd,
              COALESCE(main.total_cdf, 0)::NUMERIC(14,2) AS total_received_cdf,
              COALESCE(main.payout_count, 0)::INT AS payout_count
       FROM shareholders s
       LEFT JOIN (
         SELECT spl.shareholder_id,
                SUM(CASE WHEN spb.status = 'VALIDATED' AND spl.currency = 'USD' THEN spl.amount ELSE 0 END) AS total_usd,
                SUM(CASE WHEN spb.status = 'VALIDATED' AND spl.currency = 'CDF' THEN spl.amount ELSE 0 END) AS total_cdf,
                COUNT(*) FILTER (WHERE spb.status = 'VALIDATED') AS payout_count
         FROM shareholder_payout_lines spl
         JOIN shareholder_payout_batches spb ON spb.id = spl.batch_id AND spb.organization_id = spl.organization_id
         WHERE spl.organization_id = $1
           AND spl.deleted_at IS NULL
           AND spb.deleted_at IS NULL
         GROUP BY spl.shareholder_id
       ) main ON main.shareholder_id = s.id
       WHERE s.id = $2
         AND s.organization_id = $1
         AND s.deleted_at IS NULL`,
      [this.context.organizationId(), id],
    );
    return requireRow(rows[0], 'Shareholder');
  }

  async shareholderHistory(id: number) {
    await this.ensureShareholderSchema();
    await this.shareholder(id);
    const { rows } = await this.db.query(
      `SELECT spl.id,
              spl.amount,
              spl.currency,
              spl.payment_method,
              spl.reference,
              spl.notes,
              spl.receipt_number,
              spl.cash_movement_id,
              spl.guarantee_cash_movement_id,
              spl.created_at,
              spb.id AS batch_id,
              spb.reference AS batch_reference,
              spb.payout_date,
              spb.source_register,
              spb.operation_type,
              spb.reason,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name
       FROM shareholder_payout_lines spl
       JOIN shareholder_payout_batches spb ON spb.id = spl.batch_id AND spb.organization_id = spl.organization_id
       LEFT JOIN app_users u ON u.id = spb.created_by
       WHERE spl.organization_id = $1
         AND spl.shareholder_id = $2
         AND spl.deleted_at IS NULL
         AND spb.deleted_at IS NULL
        ORDER BY spb.payout_date DESC, spl.id DESC`,
      [this.context.organizationId(), id],
    );
    return rows;
  }

  async createShareholder(body: Record<string, unknown>) {
    await this.ensureShareholderSchema();
    const payload = this.normalizeShareholderPayload(body);
    const { rows } = await this.db.query(
      `INSERT INTO shareholders
        (organization_id, shareholder_type, display_name, first_name, last_name, company_name, phone, email,
         identity_number, address, ownership_percentage, notes, status, created_by)
       VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        this.context.organizationId(),
        payload.shareholder_type,
        payload.display_name,
        payload.first_name,
        payload.last_name,
        payload.company_name,
        payload.phone,
        payload.email,
        payload.identity_number,
        payload.address,
        payload.ownership_percentage,
        payload.notes,
        payload.status,
        this.context.userId() ?? null,
      ],
    );
    const shareholder = requireRow(rows[0], 'Shareholder');
    await this.db.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, 'SHAREHOLDER_CREATED', 'shareholders', $3, 'POST', '/api/shareholders', 201, $4::JSONB)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        String(shareholder.id),
        JSON.stringify({
          shareholder_id: shareholder.id,
          shareholder_type: shareholder.shareholder_type,
          display_name: shareholder.display_name,
          status: shareholder.status,
        }),
      ],
    );
    return shareholder;
  }

  async updateShareholder(id: number, body: Record<string, unknown>) {
    await this.ensureShareholderSchema();
    await this.shareholder(id);
    const payload = this.normalizeShareholderPayload(body);
    const { rows } = await this.db.query(
      `UPDATE shareholders
       SET shareholder_type = $3,
           display_name = $4,
           first_name = $5,
           last_name = $6,
           company_name = $7,
           phone = $8,
           email = $9,
           identity_number = $10,
           address = $11,
           ownership_percentage = $12,
           notes = $13,
           status = $14,
           archived_at = CASE WHEN $14::VARCHAR(20) = 'ARCHIVED' THEN COALESCE(archived_at, NOW()) ELSE NULL END,
           updated_at = NOW()
       WHERE id = $2
         AND organization_id = $1
         AND deleted_at IS NULL
       RETURNING *`,
      [
        this.context.organizationId(),
        id,
        payload.shareholder_type,
        payload.display_name,
        payload.first_name,
        payload.last_name,
        payload.company_name,
        payload.phone,
        payload.email,
        payload.identity_number,
        payload.address,
        payload.ownership_percentage,
        payload.notes,
        payload.status,
      ],
    );
    const shareholder = requireRow(rows[0], 'Shareholder');
    await this.db.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, 'SHAREHOLDER_UPDATED', 'shareholders', $3, 'PATCH', $4, 200, $5::JSONB)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        String(shareholder.id),
        `/api/shareholders/${shareholder.id}`,
        JSON.stringify({
          shareholder_id: shareholder.id,
          shareholder_type: shareholder.shareholder_type,
          display_name: shareholder.display_name,
          status: shareholder.status,
        }),
      ],
    );
    return shareholder;
  }

  async shareholderPayoutFormData(sourceRegister: 'MAIN_CASH' | 'GUARANTEE_CASH' | 'BANK') {
    await this.ensureShareholderSchema();
    this.assertShareholderPayoutPermission(sourceRegister);
    if (sourceRegister === 'BANK') {
      await this.ensureBankSchema();
    }
    const shareholders = await this.db.query(
      `SELECT id, display_name, shareholder_type, phone, email
       FROM shareholders
       WHERE organization_id = $1
         AND deleted_at IS NULL
         AND status = 'ACTIVE'
      ORDER BY display_name`,
      [this.context.organizationId()],
    );
    const bankAccounts = sourceRegister === 'BANK'
      ? await this.shareholderBankAccounts()
      : [];
    const balances = sourceRegister === 'MAIN_CASH'
      ? await this.shareholderMainCashBalances()
      : sourceRegister === 'GUARANTEE_CASH'
        ? await this.shareholderGuaranteeCashBalances()
        : this.shareholderBankBalances(bankAccounts);
    return {
      source_register: sourceRegister,
      shareholders: shareholders.rows,
      balances,
      bank_accounts: bankAccounts,
      payment_methods: [
        { value: 'CASH', label: 'Espèces' },
        { value: 'BANK', label: 'Banque' },
        { value: 'MOBILE_MONEY', label: 'Mobile Money' },
      ],
      operation_types: [
        { value: 'SHAREHOLDER_REPAYMENT', label: 'Remboursement actionnaire' },
        { value: 'SHAREHOLDER_CURRENT_ACCOUNT', label: 'Compte courant actionnaire' },
        { value: 'DISTRIBUTION', label: 'Distribution' },
        { value: 'ADVANCE', label: 'Avance' },
        { value: 'OTHER', label: 'Autre' },
      ],
    };
  }

  async createShareholderPayout(sourceRegister: 'MAIN_CASH' | 'GUARANTEE_CASH' | 'BANK', body: Record<string, unknown>) {
    await this.ensureShareholderSchema();
    this.assertShareholderPayoutPermission(sourceRegister);
    return this.db.transaction(async (client) => this.createShareholderPayoutInTransaction(client, sourceRegister, body));
  }

  async shareholderPayoutBatch(id: number) {
    await this.ensureShareholderSchema();
    const { rows } = await this.db.query(
      `SELECT spb.*,
              o.name AS organization_name,
              ba.bank_name,
              ba.account_name AS bank_account_name,
              ba.account_number AS bank_account_number,
              ba.currency AS bank_account_currency,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name
       FROM shareholder_payout_batches spb
       JOIN organizations o ON o.id = spb.organization_id
       LEFT JOIN app_users u ON u.id = spb.created_by
       LEFT JOIN bank_accounts ba ON ba.id = spb.bank_account_id AND ba.organization_id = spb.organization_id AND ba.deleted_at IS NULL
       WHERE spb.organization_id = $1
         AND spb.id = $2`,
      [this.context.organizationId(), id],
    );
    const batch = requireRow(rows[0], 'Shareholder payout batch');
    const lines = await this.db.query(
      `SELECT spl.*,
              s.display_name AS shareholder_name,
              s.shareholder_type,
              cm.piece_number AS cash_piece_number,
              bt.id AS bank_transaction_id,
              bt.transaction_number AS bank_transaction_number,
              bt.reference AS bank_reference,
              bt.bank_account_id,
              ba.bank_name,
              ba.account_name AS bank_account_name,
              ba.account_number AS bank_account_number
       FROM shareholder_payout_lines spl
       JOIN shareholders s ON s.id = spl.shareholder_id AND s.organization_id = spl.organization_id
       LEFT JOIN cash_movements cm ON cm.id = spl.cash_movement_id AND cm.organization_id = spl.organization_id
       LEFT JOIN bank_transactions bt ON bt.id = spl.bank_transaction_id AND bt.organization_id = spl.organization_id
       LEFT JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.organization_id = bt.organization_id
       WHERE spl.organization_id = $1
         AND spl.batch_id = $2
         AND spl.deleted_at IS NULL
        ORDER BY s.display_name, spl.id`,
      [this.context.organizationId(), id],
    );
    return { ...batch, lines: lines.rows };
  }

  async shareholderPayoutLineReceipt(id: number) {
    await this.ensureShareholderSchema();
    const { rows } = await this.db.query(
      `SELECT spl.*,
              spb.reference AS batch_reference,
              spb.source_register,
              spb.operation_type,
              spb.reason,
              spb.notes AS batch_notes,
              spb.payout_date,
              spb.bank_account_id,
              o.name AS organization_name,
              ba.bank_name,
              ba.account_name AS bank_account_name,
              ba.account_number AS bank_account_number,
              ba.currency AS bank_account_currency,
              s.display_name AS shareholder_name,
              s.shareholder_type,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name,
              cm.piece_number AS cash_piece_number,
              bt.id AS bank_transaction_id,
              bt.transaction_number AS bank_transaction_number,
              bt.reference AS bank_reference
       FROM shareholder_payout_lines spl
       JOIN shareholder_payout_batches spb ON spb.id = spl.batch_id AND spb.organization_id = spl.organization_id
       JOIN organizations o ON o.id = spl.organization_id
       JOIN shareholders s ON s.id = spl.shareholder_id AND s.organization_id = spl.organization_id
       LEFT JOIN app_users u ON u.id = spb.created_by
       LEFT JOIN cash_movements cm ON cm.id = spl.cash_movement_id AND cm.organization_id = spl.organization_id
       LEFT JOIN bank_transactions bt ON bt.id = spl.bank_transaction_id AND bt.organization_id = spl.organization_id
       LEFT JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.organization_id = bt.organization_id
       WHERE spl.organization_id = $1
         AND spl.id = $2`,
      [this.context.organizationId(), id],
    );
    return requireRow(rows[0], 'Shareholder payout receipt');
  }

  async payLeaseGuarantee(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lease-guarantee-payment-${this.context.organizationId()}-${id}`]);
      const lease = await client.query(
        `SELECT l.*,
                CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
                END AS tenant_name,
                u.number AS unit_number,
                l.lease_number
         FROM leases l
         LEFT JOIN tenants t ON t.id = l.tenant_id AND t.organization_id = l.organization_id AND t.deleted_at IS NULL
         LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = l.organization_id AND u.deleted_at IS NULL
         WHERE l.id = $1 AND l.organization_id = $2 AND l.deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const row = requireRow(lease.rows[0], 'Lease');
      const exchangeRate = await this.exchangeRate();
      const paymentCurrency = String(body.payment_currency ?? 'USD').toUpperCase();
      const amountUsd = Number(body.amount_usd ?? (paymentCurrency === 'USD' ? body.amount : 0)) || 0;
      const amountCdf = Number(body.amount_cdf ?? 0) || 0;
      const exchangeRateUsed = Number(body.exchange_rate_used ?? exchangeRate?.rate ?? 0) || null;
      const exchangeRateDate = body.exchange_rate_date ?? exchangeRate?.effectiveDate ?? null;
      if (!['USD', 'CDF', 'MIXED'].includes(paymentCurrency)) {
        throw new BadRequestException('Devise de paiement invalide.');
      }
      if (!Number.isFinite(amountUsd) || amountUsd < 0 || !Number.isFinite(amountCdf) || amountCdf < 0) {
        throw new BadRequestException('Montant de paiement invalide.');
      }
      if (amountUsd <= 0 && amountCdf <= 0) {
        throw new BadRequestException('Le montant de la garantie doit etre superieur a 0.');
      }
      if ((paymentCurrency === 'CDF' || paymentCurrency === 'MIXED' || amountCdf > 0) && (!exchangeRateUsed || exchangeRateUsed <= 0)) {
        throw new BadRequestException('Un taux de change est requis pour un paiement de garantie en CDF.');
      }
      const paymentMethodUsd = String(body.payment_method_usd ?? body.payment_method ?? 'CASH').toUpperCase();
      const paymentMethodCdf = String(body.payment_method_cdf ?? body.payment_method ?? 'CASH').toUpperCase();
      if (!['CASH', 'BANK', 'MOBILE_MONEY'].includes(paymentMethodUsd) || !['CASH', 'BANK', 'MOBILE_MONEY'].includes(paymentMethodCdf)) {
        throw new BadRequestException('Mode de paiement invalide.');
      }
      if (paymentCurrency === 'MIXED' && (paymentMethodUsd === 'BANK' || paymentMethodCdf === 'BANK')) {
        throw new BadRequestException('Le paiement mixte de garantie bancaire n est pas encore pris en charge.');
      }
      const paymentMethod = amountUsd > 0 ? paymentMethodUsd : paymentMethodCdf;
      const isBankPayment = paymentMethod === 'BANK';
      const bankAccount = isBankPayment
        ? await this.validateBankAccountForGuarantee(client, Number(body.bank_account_id ?? 0), paymentCurrency)
        : null;
      const bankGuaranteeTransactionType = isBankPayment
        ? await this.bankGuaranteeTransactionType(client, 'GUARANTEE_PAYMENT')
        : 'MANUAL_ADJUSTMENT';
      if (!isBankPayment) {
        await this.ensureGuaranteeCashSchema();
      }
      const cdfEquivalentUsd = amountCdf > 0 && exchangeRateUsed ? Number((amountCdf / exchangeRateUsed).toFixed(2)) : 0;
      const amount = Number((amountUsd + cdfEquivalentUsd).toFixed(2));
      const guarantee = await this.leaseGuarantee(id);
      const guaranteeAmount = Number(guarantee?.amount ?? row.rental_guarantee_amount ?? 0);
      const paidAmount = Number(guarantee?.paid_amount ?? row.rental_guarantee_paid ?? 0) + amount;
      if (guaranteeAmount > 0 && paidAmount > guaranteeAmount + 0.01) {
        throw new BadRequestException('Le paiement depasse le montant restant de la garantie.');
      }
      const status = paidAmount >= guaranteeAmount ? 'PAID' : paidAmount > 0 ? 'PARTIAL' : 'NOT_PAID';
      await this.upsertLeaseGuarantee(client, id, {
        amount: guaranteeAmount,
        paid_amount: paidAmount,
        payment_date: String(body.payment_date ?? new Date().toISOString().slice(0, 10)),
        status,
      });
      const persistedGuarantee = await this.leaseGuaranteeInTransaction(client, id);
      const receiptNumber = await this.nextPaymentReceiptNumber(client);
      const paymentDate = String(body.payment_date ?? new Date().toISOString().slice(0, 10));
      const normalizedReference = body.reference ? String(body.reference) : `GAR-${id}`;
      const idempotencyKey = [
        'GUARANTEE',
        this.context.organizationId(),
        id,
        persistedGuarantee.id,
        paymentDate,
        amount.toFixed(2),
        amountUsd.toFixed(2),
        amountCdf.toFixed(2),
        normalizedReference,
      ].join(':');
      const paymentResult = await client.query(
        `INSERT INTO payments
          (invoice_id, payment_date, amount, payment_method, reference, notes, payer_name, receipt_number,
           currency, amount_usd, amount_cdf, exchange_rate_used, exchange_rate_date, cdf_equivalent_usd, total_equivalent_usd, organization_id,
           payment_type, lease_guarantee_id, idempotency_key)
         VALUES
          (NULL, $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13, $2, $14,
           'GUARANTEE', $15, $16)
         ON CONFLICT (organization_id, idempotency_key)
         WHERE deleted_at IS NULL AND idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          paymentDate,
          amount,
          paymentMethod,
          normalizedReference,
          body.notes ? String(body.notes) : 'Paiement garantie locative',
          row.tenant_name ?? (row.tenant_id ? `Locataire #${row.tenant_id}` : null),
          receiptNumber,
          paymentCurrency,
          amountUsd,
          amountCdf,
          exchangeRateUsed,
          exchangeRateDate,
          cdfEquivalentUsd,
          this.context.organizationId(),
          persistedGuarantee.id,
          idempotencyKey,
        ],
      );
      if (!paymentResult.rows[0]) {
        throw new ConflictException('Ce paiement de garantie est deja en cours de traitement ou deja enregistre.');
      }
      const movements = [];
      if (amountUsd > 0 && !isBankPayment) {
        const movement = await this.createGuaranteeCashMovementInTransaction(client, {
          movement_type: 'GARANTY_PAYMENT_IN',
          type: 'IN',
          amount: amountUsd,
          movement_date: paymentDate,
          lease_id: id,
          lease_guarantee_id: persistedGuarantee.id,
          payment_id: paymentResult.rows[0].id,
          tenant_id: row.tenant_id,
          reference: normalizedReference,
          reason: 'Paiement garantie locative',
          notes: body.notes ? String(body.notes) : null,
          currency: 'USD',
          equivalent_usd: amountUsd,
        });
        await this.auditGuaranteeCash(client, 'GARANTY_PAYMENT_IN', movement.id, { payment_id: paymentResult.rows[0].id, amount: amountUsd, currency: 'USD' });
        movements.push(movement);
      }
      if (amountCdf > 0 && !isBankPayment) {
        const movement = await this.createGuaranteeCashMovementInTransaction(client, {
          movement_type: 'GARANTY_PAYMENT_IN',
          type: 'IN',
          amount: amountCdf,
          movement_date: paymentDate,
          lease_id: id,
          lease_guarantee_id: persistedGuarantee.id,
          payment_id: paymentResult.rows[0].id,
          tenant_id: row.tenant_id,
          reference: normalizedReference,
          reason: 'Paiement garantie locative',
          notes: body.notes ? String(body.notes) : null,
          currency: 'CDF',
          exchange_rate_used: exchangeRateUsed,
          exchange_rate_date: exchangeRateDate,
          equivalent_usd: cdfEquivalentUsd,
        });
        await this.auditGuaranteeCash(client, 'GARANTY_PAYMENT_IN', movement.id, { payment_id: paymentResult.rows[0].id, amount: amountCdf, currency: 'CDF' });
        movements.push(movement);
      }
      let bankTransaction: Record<string, unknown> | null = null;
      if (isBankPayment && bankAccount) {
        bankTransaction = await this.createGuaranteeBankTransactionInTransaction(client, {
          bankAccount,
          amount: paymentCurrency === 'CDF' ? amountCdf : amountUsd,
          currency: paymentCurrency === 'CDF' ? 'CDF' : 'USD',
          receiptNumber: paymentResult.rows[0].receipt_number,
          reference: normalizedReference,
          createdBy: this.context.userId() ?? null,
          transactionType: bankGuaranteeTransactionType,
          sourceModule: 'GUARANTEES',
          direction: 'IN',
          sourceEntityType: 'GUARANTEE',
          sourceEntityId: Number(paymentResult.rows[0].id),
          description: 'Paiement de garantie locative',
          tenantName: row.tenant_name ?? null,
          leaseNumber: row.lease_number ?? null,
          unitNumber: row.unit_number ?? null,
        });
      }
      await client.query(
        `UPDATE payments
         SET guarantee_cash_movement_id = $2
         WHERE id = $1 AND organization_id = $3`,
        [paymentResult.rows[0].id, movements[0]?.id ?? null, this.context.organizationId()],
      );
      return {
        guarantee: await this.leaseGuaranteeInTransaction(client, id),
        payment_id: paymentResult.rows[0].id,
        receipt_number: paymentResult.rows[0].receipt_number,
        cash_movement_id: movements[0]?.id ?? null,
        bank_transaction: bankTransaction,
        movement: movements[0] ?? null,
        movements,
      };
    });
  }

  async refundLeaseGuarantee(id: number, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lease-guarantee-refund-${this.context.organizationId()}-${id}`]);
      const lease = await client.query(
        `SELECT l.*,
                CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                     ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
                END AS tenant_name,
                u.number AS unit_number,
                l.lease_number
         FROM leases l
         LEFT JOIN tenants t ON t.id = l.tenant_id AND t.organization_id = l.organization_id AND t.deleted_at IS NULL
         LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = l.organization_id AND u.deleted_at IS NULL
         WHERE l.id = $1 AND l.organization_id = $2 AND l.deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const row = requireRow(lease.rows[0], 'Lease');
      const exchangeRate = await this.exchangeRate();
      const paymentCurrency = String(body.payment_currency ?? 'USD').toUpperCase();
      const amountUsd = Number(body.amount_usd ?? (paymentCurrency === 'USD' ? body.amount : 0)) || 0;
      const amountCdf = Number(body.amount_cdf ?? 0) || 0;
      const exchangeRateUsed = Number(body.exchange_rate_used ?? exchangeRate?.rate ?? 0) || null;
      const exchangeRateDate = body.exchange_rate_date ?? exchangeRate?.effectiveDate ?? null;
      if (!['USD', 'CDF'].includes(paymentCurrency)) {
        throw new BadRequestException('Devise de remboursement invalide.');
      }
      if (!Number.isFinite(amountUsd) || amountUsd < 0 || !Number.isFinite(amountCdf) || amountCdf < 0) {
        throw new BadRequestException('Montant de remboursement invalide.');
      }
      if (amountUsd <= 0 && amountCdf <= 0) {
        throw new BadRequestException('Le remboursement de la garantie doit etre superieur a 0.');
      }
      if ((paymentCurrency === 'CDF' || amountCdf > 0) && (!exchangeRateUsed || exchangeRateUsed <= 0)) {
        throw new BadRequestException('Un taux de change est requis pour un remboursement de garantie en CDF.');
      }
      const paymentMethod = String(body.payment_method ?? 'CASH').toUpperCase();
      if (!['CASH', 'BANK', 'MOBILE_MONEY'].includes(paymentMethod)) {
        throw new BadRequestException('Mode de remboursement invalide.');
      }
      if (paymentCurrency === 'CDF' && paymentMethod === 'BANK' && (!exchangeRateUsed || exchangeRateUsed <= 0)) {
        throw new BadRequestException('Un taux de change est requis pour un remboursement de garantie bancaire en CDF.');
      }
      const isBankPayment = paymentMethod === 'BANK';
      const bankAccount = isBankPayment
        ? await this.validateBankAccountForGuarantee(client, Number(body.bank_account_id ?? 0), paymentCurrency)
        : null;
      const bankGuaranteeTransactionType = isBankPayment
        ? await this.bankGuaranteeTransactionType(client, 'GUARANTEE_REFUND')
        : 'MANUAL_ADJUSTMENT';
      if (!isBankPayment) {
        await this.ensureGuaranteeCashSchema();
      }
      const cdfEquivalentUsd = amountCdf > 0 && exchangeRateUsed ? Number((amountCdf / exchangeRateUsed).toFixed(2)) : 0;
      const amount = Number((amountUsd + cdfEquivalentUsd).toFixed(2));
      const paymentDate = String(body.payment_date ?? new Date().toISOString().slice(0, 10));
      const normalizedReference = body.reference ? String(body.reference) : `GAR-REF-${id}`;
      const refundMovementAmount = paymentCurrency === 'CDF' ? amountCdf : amountUsd;
      const refundMovementEquivalentUsd = paymentCurrency === 'CDF' ? cdfEquivalentUsd : amountUsd;
      if (!isBankPayment) {
        const duplicate = await client.query(
          `SELECT id
           FROM guarantee_cash_movements
           WHERE organization_id = $1
             AND lease_id = $2
             AND movement_type = 'GARANTY_REFUND'
             AND type = 'OUT'
             AND amount = $3
             AND currency = $4
             AND movement_date = $5::DATE
             AND COALESCE(reference, '') = $6
             AND deleted_at IS NULL
           LIMIT 1`,
          [this.context.organizationId(), id, refundMovementAmount, paymentCurrency, paymentDate, normalizedReference],
        );
        if (duplicate.rows[0]) {
          throw new ConflictException('Ce remboursement de garantie est deja enregistre.');
        }
      }
      const guarantee = await this.leaseGuarantee(id);
      const guaranteeAmount = Number(guarantee?.amount ?? row.rental_guarantee_amount ?? 0);
      const paidAmount = Number(guarantee?.paid_amount ?? row.rental_guarantee_paid ?? 0);
      if (amount > paidAmount + 0.01) {
        throw new BadRequestException('Le remboursement depasse le montant deja paye.');
      }
      const nextPaidAmount = Math.max(Number((paidAmount - amount).toFixed(2)), 0);
      const status = nextPaidAmount >= guaranteeAmount ? 'PAID' : nextPaidAmount > 0 ? 'PARTIAL' : 'REFUNDED';
      await this.upsertLeaseGuarantee(client, id, {
        amount: guaranteeAmount,
        paid_amount: nextPaidAmount,
        payment_date: guarantee?.payment_date ?? null,
        status,
      });
      const movements = [];
      let bankTransaction: Record<string, unknown> | null = null;
      if (isBankPayment && bankAccount) {
        bankTransaction = await this.createGuaranteeBankTransactionInTransaction(client, {
          bankAccount,
          amount: refundMovementAmount,
          currency: paymentCurrency === 'CDF' ? 'CDF' : 'USD',
          receiptNumber: normalizedReference,
          reference: normalizedReference,
          createdBy: this.context.userId() ?? null,
          transactionType: bankGuaranteeTransactionType,
          sourceModule: 'GUARANTEES',
          direction: 'OUT',
          sourceEntityType: 'GUARANTEE_REFUND',
          sourceEntityId: id,
          description: 'Remboursement de garantie locative',
          tenantName: row.tenant_name ?? null,
          leaseNumber: row.lease_number ?? null,
          unitNumber: row.unit_number ?? null,
        });
      } else {
        const movement = await this.createGuaranteeCashMovementInTransaction(client, {
          movement_type: 'GARANTY_REFUND',
          type: 'OUT',
          amount: refundMovementAmount,
          movement_date: paymentDate,
          lease_id: id,
          lease_guarantee_id: guarantee?.id ?? null,
          tenant_id: row.tenant_id,
          reference: normalizedReference,
          reason: 'Remboursement garantie locative',
          notes: body.notes ? String(body.notes) : null,
          currency: paymentCurrency,
          exchange_rate_used: exchangeRateUsed,
          exchange_rate_date: exchangeRateDate,
          equivalent_usd: refundMovementEquivalentUsd,
        });
        await this.auditGuaranteeCash(client, 'GARANTY_REFUND', movement.id, { amount: refundMovementAmount, lease_id: id });
        movements.push(movement);
      }
      return {
        guarantee: await this.leaseGuaranteeInTransaction(client, id),
        bank_transaction: bankTransaction,
        movement: movements[0] ?? null,
        movements,
      };
    });
  }

  private async nextPaymentReceiptNumber(client: PoolClient) {
    const year = new Date().getFullYear();
    const { rows } = await client.query(
      `SELECT COALESCE(MAX((SUBSTRING(receipt_number FROM $1))::INT), 0) + 1 AS value
       FROM payments
       WHERE receipt_number LIKE $2 AND organization_id = $3`,
      [`RCPT-${year}-([0-9]+)`, `RCPT-${year}-%`, this.context.organizationId()],
    );
    return `RCPT-${year}-${String(rows[0].value).padStart(4, '0')}`;
  }

  private async validateBankAccountForGuarantee(client: PoolClient, bankAccountId: number | undefined, paymentCurrency: string) {
    const accountId = Number(bankAccountId ?? 0);
    if (!accountId) {
      throw new BadRequestException('Un compte bancaire actif est requis pour un paiement de garantie par banque.');
    }
    const { rows } = await client.query(
      `SELECT id, bank_name, account_name, currency, status
       FROM bank_accounts
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [accountId, this.context.organizationId()],
    );
    const account = requireRow(rows[0], 'Bank account');
    if (String(account.status).toUpperCase() !== 'ACTIVE') {
      throw new BadRequestException('Le compte bancaire selectionne doit etre actif.');
    }
    if (String(account.currency).toUpperCase() !== String(paymentCurrency).toUpperCase()) {
      throw new BadRequestException('La devise du compte bancaire doit correspondre a celle de la garantie.');
    }
    return account;
  }

  private async validateBankAccountForTenantCredit(client: PoolClient, bankAccountId: number | undefined, paymentCurrency: string) {
    const accountId = Number(bankAccountId ?? 0);
    if (!accountId) {
      throw new BadRequestException('Un compte bancaire actif est requis pour un crédit locataire par banque.');
    }
    const { rows } = await client.query(
      `SELECT id, bank_name, account_name, currency, status
       FROM bank_accounts
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [accountId, this.context.organizationId()],
    );
    const account = requireRow(rows[0], 'Bank account');
    if (String(account.status).toUpperCase() !== 'ACTIVE') {
      throw new ConflictException('Le compte bancaire selectionne doit etre actif.');
    }
    if (String(account.currency).toUpperCase() !== String(paymentCurrency).toUpperCase()) {
      throw new ConflictException('La devise du compte bancaire doit correspondre a celle du crédit locataire.');
    }
    return account;
  }

  private async validateExpenseCategory(client: PoolClient, categoryCode: unknown) {
    const code = String(categoryCode ?? '').trim();
    if (!code) {
      throw new BadRequestException('La catégorie de dépense est obligatoire.');
    }
    const { rows } = await client.query(
      `SELECT id, code, name, status
       FROM cash_expense_categories
       WHERE organization_id = $1
         AND code = $2
         AND deleted_at IS NULL`,
      [this.context.organizationId(), code],
    );
    const category = requireRow(rows[0], 'Cash expense category');
    if (String(category.status).toUpperCase() !== 'ACTIVE') {
      throw new ConflictException('La catégorie de dépense sélectionnée doit etre active.');
    }
    return category;
  }

  private async validateBankAccountForExpense(client: PoolClient, bankAccountId: number | undefined, currency: string) {
    const accountId = Number(bankAccountId ?? 0);
    if (!accountId) {
      throw new BadRequestException('Un compte bancaire actif est requis pour une dépense bancaire.');
    }
    const { rows } = await client.query(
      `SELECT ba.*,
              COALESCE(tx.current_balance, 0)::NUMERIC(14,2) AS current_balance
       FROM bank_accounts ba
       LEFT JOIN (
         SELECT bt.bank_account_id,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE -bt.amount END) AS current_balance
         FROM bank_transactions bt
         WHERE bt.organization_id = $1
         GROUP BY bt.bank_account_id
       ) tx ON tx.bank_account_id = ba.id
       WHERE ba.id = $2
         AND ba.organization_id = $1
         AND ba.deleted_at IS NULL
       FOR UPDATE`,
      [this.context.organizationId(), accountId],
    );
    const account = rows[0];
    if (!account) {
      throw new NotFoundException('Compte bancaire introuvable dans cette organisation.');
    }
    if (String(account.status).toUpperCase() !== 'ACTIVE') {
      throw new ConflictException('Le compte bancaire selectionne doit etre actif.');
    }
    if (String(account.currency).toUpperCase() !== String(currency).toUpperCase()) {
      throw new ConflictException('La devise du compte bancaire doit correspondre a celle de la dépense.');
    }
    return account;
  }

  private async createBankExpenseInTransaction(client: PoolClient, body: Record<string, unknown>) {
    const category = await this.validateExpenseCategory(client, body.category);
    const currency = String(body.currency ?? '').trim().toUpperCase();
    const amount = Number(body.amount ?? 0);
    const movementDate = this.normalizeLeasePayloadDate(body.movement_date ?? this.localDateString(new Date()), 'movement_date', true);
    const transactionType = await this.bankGuaranteeTransactionType(client, 'BANK_EXPENSE');
    const supportsCategory = await this.columnExists('bank_transactions', 'category');
    const supportsAttachmentName = await this.columnExists('bank_transactions', 'attachment_file_name');
    const supportsAttachmentUrl = await this.columnExists('bank_transactions', 'attachment_file_url');
    if (!['USD', 'CDF'].includes(currency)) {
      throw new BadRequestException('Devise bancaire invalide.');
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Le montant de la dépense bancaire est invalide.');
    }
    const bankAccount = await this.validateBankAccountForExpense(client, Number(body.bank_account_id ?? 0), currency);
    const transactionNumber = await this.nextBankTransactionNumber(client);
    const normalizedReference = String(body.reference ?? '').trim() || null;
    const supplierName = String(body.supplier ?? '').trim() || null;
    const description = String(body.description ?? '').trim() || String(body.label ?? '').trim() || category.name;
    const idempotencyKey = String(body.idempotency_key ?? [
      'BANK_EXPENSE',
      this.context.organizationId(),
      bankAccount.id,
      category.code,
      movementDate,
      currency,
      amount.toFixed(2),
      normalizedReference ?? supplierName ?? 'EXPENSE',
    ].join(':'));
    const insertColumns = [
      'organization_id',
      'bank_account_id',
      'transaction_number',
      'transaction_date',
      'direction',
      'transaction_type',
      'amount',
      'currency',
      'reference',
      'description',
      'counterparty_name',
      'source_module',
      'source_entity_type',
      'source_entity_id',
      'status',
      'reversal_of_id',
      'idempotency_key',
      'created_by',
    ];
    const insertValues: unknown[] = [
      this.context.organizationId(),
      Number(bankAccount.id),
      transactionNumber,
      movementDate,
      'OUT',
      transactionType,
      amount,
      String(currency).toUpperCase(),
      normalizedReference,
      description,
      supplierName,
      'EXPENSES',
      'EXPENSE',
      null,
      'VALIDATED',
      null,
      idempotencyKey,
      this.context.userId() ?? 1,
    ];
    if (supportsCategory) {
      insertColumns.push('category');
      insertValues.push(category.code);
    }
    if (supportsAttachmentName) {
      insertColumns.push('attachment_file_name');
      insertValues.push(body.attachment_file_name ?? null);
    }
    if (supportsAttachmentUrl) {
      insertColumns.push('attachment_file_url');
      insertValues.push(body.attachment_file_url ?? null);
    }
    const insertPlaceholders = insertValues.map((_, index) => `$${index + 1}`);
    const { rows } = await client.query(
      `INSERT INTO bank_transactions
        (${insertColumns.join(', ')})
       VALUES
        (${insertPlaceholders.join(', ')})
       ON CONFLICT (organization_id, idempotency_key)
       WHERE idempotency_key IS NOT NULL
       DO NOTHING
       RETURNING *`,
      insertValues,
    );
    let transaction = rows[0];
    if (!transaction) {
      const existing = await client.query(
        `SELECT *
         FROM bank_transactions
         WHERE organization_id = $1
           AND idempotency_key = $2
         LIMIT 1`,
        [this.context.organizationId(), idempotencyKey],
      );
      transaction = existing.rows[0];
    }
    transaction = requireRow(transaction, 'Bank transaction');
    if (!transaction.source_entity_id) {
      const updateValues: unknown[] = [transaction.id, transaction.id];
      const updateSet: string[] = ['source_entity_id = $2'];
      if (supportsCategory) {
        updateValues.push(category.code);
        updateSet.push(`category = COALESCE($${updateValues.length}, category)`);
      }
      if (supportsAttachmentName) {
        updateValues.push(body.attachment_file_name ?? null);
        updateSet.push(`attachment_file_name = COALESCE($${updateValues.length}, attachment_file_name)`);
      }
      if (supportsAttachmentUrl) {
        updateValues.push(body.attachment_file_url ?? null);
        updateSet.push(`attachment_file_url = COALESCE($${updateValues.length}, attachment_file_url)`);
      }
      updateValues.push(this.context.organizationId());
      const updated = await client.query(
        `UPDATE bank_transactions
         SET ${updateSet.join(', ')}
         WHERE id = $1 AND organization_id = $${updateValues.length}
         RETURNING *`,
        updateValues,
      );
      transaction = requireRow(updated.rows[0], 'Bank transaction');
    }
    return transaction;
  }

  private async bankGuaranteeTransactionType(client: PoolClient, transactionType: string) {
    const { rows } = await client.query(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'public'
           AND t.relname = 'bank_transactions'
           AND c.contype = 'c'
           AND pg_get_constraintdef(c.oid) ILIKE '%' || $1 || '%'
       ) AS supported`,
      [transactionType],
    );
    return rows[0]?.supported ? transactionType : 'MANUAL_ADJUSTMENT';
  }

  private async createGuaranteeBankTransactionInTransaction(
    client: PoolClient,
    payload: {
      bankAccount: { id: number; bank_name?: string | null; account_name?: string | null; currency: string };
      amount: number;
      currency: string;
      receiptNumber: string;
      reference?: string | null;
      createdBy: number | null;
      transactionType: string;
      sourceModule: string;
      direction: 'IN' | 'OUT';
      sourceEntityType: string;
      sourceEntityId: number;
      description: string;
      tenantName?: string | null;
      leaseNumber?: number | string | null;
      unitNumber?: string | null;
    },
  ) {
    const transactionNumber = await this.nextBankTransactionNumber(client);
    const amount = Number(payload.amount ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Le montant du mouvement bancaire est invalide.');
    }
    const { rows } = await client.query(
      `INSERT INTO bank_transactions
        (organization_id, bank_account_id, transaction_number, transaction_date, direction, transaction_type, amount, currency,
         reference, description, counterparty_name, source_module, source_entity_type, source_entity_id, status, reversal_of_id,
         idempotency_key, created_by)
       VALUES
        ($1, $2, $3, CURRENT_DATE, $4, $5, $6, $7,
         $8, $9, $10, $11, $12, $13, 'VALIDATED', NULL,
         $14, $15)
       RETURNING *`,
      [
        this.context.organizationId(),
        payload.bankAccount.id,
        transactionNumber,
        payload.direction,
        payload.transactionType,
        amount,
        String(payload.currency).toUpperCase(),
        String(payload.reference ?? '').trim() || payload.receiptNumber,
        payload.description,
        payload.tenantName ?? null,
        payload.sourceModule,
        payload.sourceEntityType,
        payload.sourceEntityId,
        `${String(payload.sourceModule).toLowerCase()}-${String(payload.direction).toLowerCase()}:${this.context.organizationId()}:${payload.sourceModule}:${payload.transactionType}:${payload.sourceEntityType}:${payload.sourceEntityId}:${payload.reference ?? payload.receiptNumber}`,
        payload.createdBy,
      ],
    );
    return rows[0];
  }

  async tenantCredits(filters: Record<string, unknown> = {}) {
    await this.ensureTenantCreditSchema();
    const values: unknown[] = [this.context.organizationId()];
    const clauses = ['tc.organization_id = $1', 'tc.deleted_at IS NULL'];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      clauses.push(sql.replace('?', `$${values.length}`));
    };
    if (filters.tenant_id) add('tc.tenant_id = ?::INT', Number(filters.tenant_id));
    if (filters.lease_id) add('tc.lease_id = ?::INT', Number(filters.lease_id));
    if (filters.status) add('tc.status = ?', String(filters.status).toUpperCase());
    if (filters.currency) add('tc.currency = ?', String(filters.currency).toUpperCase());
    if (filters.start) add('tc.payment_date >= ?::DATE', String(filters.start));
    if (filters.end) add('tc.payment_date <= ?::DATE', String(filters.end));
    if (filters.id) add('tc.id = ?::INT', Number(filters.id));
    const search = String(filters.search ?? '').trim();
    if (search) {
      const placeholders = [1, 2, 3, 4, 5].map(() => {
        values.push(search);
        return `$${values.length}`;
      });
      clauses.push(`(
        tc.reference ILIKE '%' || ${placeholders[0]} || '%'
        OR p.receipt_number ILIKE '%' || ${placeholders[1]} || '%'
        OR tenant_name.name ILIKE '%' || ${placeholders[2]} || '%'
        OR u.number ILIKE '%' || ${placeholders[3]} || '%'
        OR b.name ILIKE '%' || ${placeholders[4]} || '%'
      )`);
    }
    const { rows } = await this.db.query(
      `SELECT tc.*, p.receipt_number, p.payment_method, p.amount_usd, p.amount_cdf, p.total_equivalent_usd,
              tenant_name.name AS tenant_name,
              t.email AS tenant_email,
              u.number AS unit_number, b.name AS building_name,
              l.lease_number
       FROM tenant_credits tc
       JOIN payments p ON p.id = tc.source_payment_id AND p.organization_id = tc.organization_id
       JOIN tenants t ON t.id = tc.tenant_id AND t.organization_id = tc.organization_id AND t.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, t.first_name, '')
                     ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
                END AS name
       ) tenant_name ON TRUE
       LEFT JOIN leases l ON l.id = tc.lease_id AND l.organization_id = tc.organization_id AND l.deleted_at IS NULL
       LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = tc.organization_id AND u.deleted_at IS NULL
       LEFT JOIN buildings b ON b.id = u.building_id AND b.organization_id = tc.organization_id AND b.deleted_at IS NULL
       WHERE ${clauses.join(' AND ')}
       ORDER BY tc.payment_date DESC, tc.id DESC`,
      values,
    );
    return rows;
  }

  async trashedTenantCredits() {
    await this.ensureTenantCreditSchema();
    const { rows } = await this.db.query(
      `SELECT tc.id,
              tc.tenant_id,
              tc.lease_id,
              tc.source_payment_id,
              tc.currency,
              tc.original_amount AS amount,
              tc.original_amount,
              tc.remaining_amount,
              tc.status,
              tc.payment_date,
              tc.reference,
              tc.notes,
              tc.receipt_number,
              tc.payment_method,
              tc.deleted_at,
              tc.deletion_reason,
              tc.organization_id,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              t.email AS tenant_email,
              u.number AS unit_number,
              b.name AS building_name,
              l.lease_number,
              p.receipt_number AS source_receipt_number,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u1.first_name, ''), ' ', COALESCE(u1.last_name, ''))), ''), u1.email) AS deleted_by_name
       FROM tenant_credits tc
       JOIN payments p ON p.id = tc.source_payment_id AND p.organization_id = tc.organization_id
       JOIN tenants t ON t.id = tc.tenant_id AND t.organization_id = tc.organization_id
       LEFT JOIN leases l ON l.id = tc.lease_id AND l.organization_id = tc.organization_id
       LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = tc.organization_id
       LEFT JOIN buildings b ON b.id = u.building_id AND b.organization_id = tc.organization_id
       LEFT JOIN app_users u1 ON u1.id = tc.deleted_by AND u1.deleted_at IS NULL
       WHERE tc.organization_id = $1
         AND tc.deleted_at IS NOT NULL
       ORDER BY tc.deleted_at DESC, tc.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async tenantCreditDetail(id: number, includeDeleted = false) {
    await this.ensureTenantCreditRefundSchema();
    const childDeletedClause = includeDeleted ? 'IS NOT NULL' : 'IS NULL';
    const { rows: direct } = await this.db.query(
      `SELECT tc.*, p.receipt_number, p.payment_method, p.amount_usd, p.amount_cdf, p.total_equivalent_usd,
              movement.id AS cash_movement_id,
              movement.piece_number AS cash_piece_number,
              movement.cash_session_id,
              movement.session_status AS cash_session_status,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, t.first_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              t.email AS tenant_email,
              u.number AS unit_number, b.name AS building_name, l.lease_number
       FROM tenant_credits tc
       JOIN payments p ON p.id = tc.source_payment_id AND p.organization_id = tc.organization_id AND p.deleted_at ${includeDeleted ? 'IS NOT NULL' : 'IS NULL'}
       JOIN tenants t ON t.id = tc.tenant_id AND t.organization_id = tc.organization_id AND t.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = tc.lease_id AND l.organization_id = tc.organization_id AND l.deleted_at IS NULL
       LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = tc.organization_id AND u.deleted_at IS NULL
       LEFT JOIN buildings b ON b.id = u.building_id AND b.organization_id = tc.organization_id AND b.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT cm.id, cm.piece_number, cm.cash_session_id, cs.status AS session_status
         FROM cash_movements cm
         LEFT JOIN cash_sessions cs ON cs.id = cm.cash_session_id
         WHERE cm.organization_id = tc.organization_id
           AND cm.deleted_at IS NULL
           AND (cm.tenant_credit_id = tc.id OR cm.payment_id = tc.source_payment_id)
         ORDER BY CASE WHEN cm.tenant_credit_id = tc.id THEN 0 ELSE 1 END, cm.id DESC
         LIMIT 1
       ) movement ON TRUE
       WHERE tc.id = $1 AND tc.organization_id = $2 AND tc.deleted_at ${includeDeleted ? 'IS NOT NULL' : 'IS NULL'}`,
      [id, this.context.organizationId()],
    );
    const credit = requireRow(direct[0], 'Tenant credit');
    const [allocations, refunds] = await Promise.all([
      this.db.query(
      `SELECT tca.id, tca.amount_applied, tca.currency, tca.created_at,
              i.id AS invoice_id, i.invoice_number, i.issue_date, i.due_date,
              p.id AS payment_id, p.payment_date
       FROM tenant_credit_allocations tca
       JOIN invoices i ON i.id = tca.invoice_id AND i.organization_id = tca.organization_id AND i.deleted_at IS NULL
       JOIN payments p ON p.id = tca.payment_id AND p.organization_id = tca.organization_id AND p.deleted_at ${childDeletedClause}
       WHERE tca.tenant_credit_id = $1
         AND tca.organization_id = $2
         AND tca.deleted_at ${childDeletedClause}
       ORDER BY tca.created_at ASC, tca.id ASC`,
      [id, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT tcr.id, tcr.amount, tcr.currency, tcr.refund_date, tcr.payment_method, tcr.reference, tcr.reason,
                tcr.cash_movement_id, tcr.receipt_number, tcr.status, tcr.created_at,
                cm.piece_number AS cash_piece_number,
                COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS created_by_name
         FROM tenant_credit_refunds tcr
         LEFT JOIN cash_movements cm ON cm.id = tcr.cash_movement_id AND cm.organization_id = tcr.organization_id AND cm.deleted_at ${childDeletedClause}
         LEFT JOIN app_users u ON u.id = tcr.created_by AND u.deleted_at IS NULL
         WHERE tcr.tenant_credit_id = $1
           AND tcr.organization_id = $2
           AND tcr.deleted_at ${childDeletedClause}
         ORDER BY tcr.refund_date ASC, tcr.id ASC`,
        [id, this.context.organizationId()],
      ),
    ]);
    const allocationsRows = allocations.rows;
    const refundsRows = refunds.rows;
    const hasAllocations = allocationsRows.length > 0;
    const hasRefunds = refundsRows.length > 0;
    const allocatedAmount = allocationsRows.reduce((sum, row) => sum + Number(row.amount_applied ?? 0), 0);
    const refundedAmount = refundsRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
    const remainingAmount = Number(credit.remaining_amount ?? 0);
    return {
      ...credit,
      allocations: allocationsRows,
      refunds: refundsRows,
      allocated_amount: allocatedAmount,
      refunded_amount: refundedAmount,
      cash_movement_id: Number(credit.cash_movement_id ?? 0) || null,
      cash_piece_number: credit.cash_piece_number ?? null,
      cash_session_status: credit.cash_session_status ?? null,
      can_refund: remainingAmount > 0,
      can_cancel: !hasAllocations && !hasRefunds && Number(credit.original_amount ?? 0) === remainingAmount,
    };
  }

  async trashedTenantCreditDetail(id: number) {
    return this.tenantCreditDetail(id, true);
  }

  async trashedTenantCreditRefunds() {
    await this.ensureTenantCreditRefundSchema();
    const parentDeletedClause = 'IS NOT NULL';
    const { rows } = await this.db.query(
      `SELECT tcr.id,
              tcr.tenant_credit_id,
              tcr.tenant_id,
              tcr.lease_id,
              tcr.amount,
              tcr.currency,
              tcr.refund_date,
              tcr.payment_method,
              tcr.reference,
              tcr.reason,
              tcr.cash_movement_id,
              tcr.receipt_number,
              tcr.status,
              tcr.deleted_at,
              tcr.deletion_reason,
              tcr.organization_id,
              tc.reference AS credit_reference,
              tc.source_payment_id,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              l.lease_number,
              u.number AS unit_number,
              b.name AS building_name,
              cm.piece_number AS cash_piece_number,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u1.first_name, ''), ' ', COALESCE(u1.last_name, ''))), ''), u1.email) AS deleted_by_name
       FROM tenant_credit_refunds tcr
       JOIN tenant_credits tc ON tc.id = tcr.tenant_credit_id AND tc.organization_id = tcr.organization_id AND tc.deleted_at ${parentDeletedClause}
       JOIN tenants t ON t.id = tcr.tenant_id AND t.organization_id = tcr.organization_id
       LEFT JOIN leases l ON l.id = tcr.lease_id AND l.organization_id = tcr.organization_id
       LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = tcr.organization_id
       LEFT JOIN buildings b ON b.id = u.building_id AND b.organization_id = tcr.organization_id
       LEFT JOIN cash_movements cm ON cm.id = tcr.cash_movement_id AND cm.organization_id = tcr.organization_id AND cm.deleted_at ${parentDeletedClause}
       LEFT JOIN app_users u1 ON u1.id = tcr.deleted_by AND u1.deleted_at IS NULL
       WHERE tcr.organization_id = $1
         AND tcr.deleted_at IS NOT NULL
       ORDER BY tcr.deleted_at DESC, tcr.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async tenantCreditRefundDetail(id: number, includeDeleted = false) {
    await this.ensureTenantCreditRefundSchema();
    const parentDeletedClause = includeDeleted ? 'IS NOT NULL' : 'IS NULL';
    const { rows } = await this.db.query(
      `SELECT tcr.*, tc.original_amount, tc.remaining_amount, tc.status AS credit_status, tc.reference AS credit_reference,
              tc.source_payment_id, tc.payment_date AS credit_payment_date,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, t.first_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              l.lease_number,
              u.number AS unit_number,
              b.name AS building_name,
              cm.piece_number AS cash_piece_number,
              p.receipt_number AS source_receipt_number,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(creator.first_name, ''), ' ', COALESCE(creator.last_name, ''))), ''), creator.email) AS created_by_name
       FROM tenant_credit_refunds tcr
       JOIN tenant_credits tc ON tc.id = tcr.tenant_credit_id AND tc.organization_id = tcr.organization_id AND tc.deleted_at ${parentDeletedClause}
       JOIN tenants t ON t.id = tcr.tenant_id AND t.organization_id = tcr.organization_id AND t.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = tcr.lease_id AND l.organization_id = tcr.organization_id AND l.deleted_at IS NULL
       LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = tcr.organization_id AND u.deleted_at IS NULL
       LEFT JOIN buildings b ON b.id = u.building_id AND b.organization_id = tcr.organization_id AND b.deleted_at IS NULL
       LEFT JOIN cash_movements cm ON cm.id = tcr.cash_movement_id AND cm.organization_id = tcr.organization_id AND cm.deleted_at ${parentDeletedClause}
       LEFT JOIN payments p ON p.id = tc.source_payment_id AND p.organization_id = tcr.organization_id AND p.deleted_at ${parentDeletedClause}
       LEFT JOIN app_users creator ON creator.id = tcr.created_by AND creator.deleted_at IS NULL
       WHERE tcr.id = $1
         AND tcr.organization_id = $2
         AND tcr.deleted_at ${includeDeleted ? 'IS NOT NULL' : 'IS NULL'}`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Tenant credit refund');
  }

  async trashedTenantCreditRefundDetail(id: number) {
    return this.tenantCreditRefundDetail(id, true);
  }

  async tenantCreditFormData() {
    const [tenants, leases, bankAccounts] = await Promise.all([
      this.db.query(
        `SELECT id,
                CASE WHEN tenant_type = 'COMPANY' THEN COALESCE(company_name, first_name, '')
                     ELSE TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''), ' ', COALESCE(post_name, '')))
                END AS name,
                tenant_number
         FROM tenants
         WHERE organization_id = $1 AND deleted_at IS NULL
         ORDER BY name`,
        [this.context.organizationId()],
      ),
      this.db.query(
        `SELECT l.id, l.tenant_id, l.lease_number, l.status, u.number AS unit_number, b.name AS building_name
         FROM leases l
         JOIN units u ON u.id = l.unit_id AND u.organization_id = l.organization_id AND u.deleted_at IS NULL
         LEFT JOIN buildings b ON b.id = u.building_id AND b.organization_id = l.organization_id AND b.deleted_at IS NULL
         WHERE l.organization_id = $1 AND l.deleted_at IS NULL AND l.archived_at IS NULL AND l.status = 'ACTIVE'
         ORDER BY b.name, u.number, l.id DESC`,
        [this.context.organizationId()],
      ),
      this.db.query(
        `SELECT id, bank_name, account_name, account_number, currency, status
         FROM bank_accounts
         WHERE organization_id = $1
           AND deleted_at IS NULL
           AND status = 'ACTIVE'
         ORDER BY bank_name, account_name, id DESC`,
        [this.context.organizationId()],
      ),
    ]);
    return {
      tenants: tenants.rows,
      leases: leases.rows,
      bankAccounts: bankAccounts.rows,
      paymentMethods: [
        { value: 'CASH', label: 'Espèces' },
        { value: 'BANK', label: 'Banque' },
        { value: 'MOBILE_MONEY', label: 'Mobile Money' },
      ],
      currencies: ['USD', 'CDF'],
    };
  }

  async createTenantCredit(body: Record<string, unknown>) {
    await this.ensureTenantCreditSchema();
    if (!this.hasPermission('payments.create')) {
      throw new ForbiddenException('Permission de création de paiement requise.');
    }
    const credit = await this.db.transaction(async (client) => {
      const tenantId = Number(body.tenant_id ?? 0);
      const leaseId = body.lease_id ? Number(body.lease_id) : null;
      const currency = String(body.currency ?? 'USD').toUpperCase();
      const amount = Number(body.amount ?? 0);
      const paymentMethod = String(body.payment_method ?? 'CASH').toUpperCase();
      const paymentDate = String(body.payment_date ?? new Date().toISOString().slice(0, 10));
      const exchangeRateUsed = Number(body.exchange_rate_used ?? 0) || null;
      const exchangeRateDate = body.exchange_rate_date ? String(body.exchange_rate_date) : null;
      if (!tenantId) throw new BadRequestException('Locataire requis.');
      if (!['USD', 'CDF'].includes(currency)) throw new BadRequestException('Devise invalide.');
      if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Montant du crédit invalide.');
      if (!['CASH', 'BANK', 'MOBILE_MONEY'].includes(paymentMethod)) throw new BadRequestException('Mode de paiement invalide.');
      if (currency === 'CDF' && (!exchangeRateUsed || exchangeRateUsed <= 0)) {
        throw new BadRequestException('Un taux de change est requis pour un crédit locataire en CDF.');
      }
      if (paymentMethod === 'BANK') {
        await this.ensureBankSchema();
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tenant-credit-${this.context.organizationId()}-${tenantId}-${paymentDate}-${amount}-${currency}`]);
      const tenant = await client.query(
        `SELECT id,
                CASE WHEN tenant_type = 'COMPANY' THEN COALESCE(company_name, first_name, '')
                     ELSE TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''), ' ', COALESCE(post_name, '')))
                END AS name
         FROM tenants
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [tenantId, this.context.organizationId()],
      );
      const tenantRow = requireRow(tenant.rows[0], 'Tenant');
      if (leaseId) {
        const lease = await client.query(
          `SELECT id FROM leases
           WHERE id = $1 AND tenant_id = $2 AND organization_id = $3
             AND deleted_at IS NULL AND archived_at IS NULL AND status = 'ACTIVE'`,
          [leaseId, tenantId, this.context.organizationId()],
        );
        requireRow(lease.rows[0], 'Lease');
      }
      const bankAccount = paymentMethod === 'BANK'
        ? await this.validateBankAccountForTenantCredit(client, Number(body.bank_account_id ?? 0), currency)
        : null;
      const amountUsd = currency === 'USD' ? amount : 0;
      const amountCdf = currency === 'CDF' ? amount : 0;
      const cdfEquivalentUsd = currency === 'CDF' && exchangeRateUsed ? Number((amount / exchangeRateUsed).toFixed(2)) : 0;
      const totalEquivalentUsd = currency === 'USD' ? amount : cdfEquivalentUsd;
      const receiptNumber = await this.nextPaymentReceiptNumber(client);
      const normalizedReference = body.reference ? String(body.reference).trim() : `CREDIT-${tenantId}-${paymentDate}`;
      const idempotencyKey = String(body.idempotency_key ?? [
        'TENANT_CREDIT',
        this.context.organizationId(),
        tenantId,
        leaseId ?? 'NOLEASE',
        paymentDate,
        currency,
        amount.toFixed(2),
        normalizedReference,
      ].join(':'));
      const payment = await client.query(
        `INSERT INTO payments
          (invoice_id, payment_date, amount, payment_method, reference, notes, payer_name, receipt_number,
           currency, amount_usd, amount_cdf, exchange_rate_used, exchange_rate_date, cdf_equivalent_usd, total_equivalent_usd,
           organization_id, payment_type, idempotency_key)
         VALUES
          (NULL, $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13, $14,
           $15, 'TENANT_CREDIT', $16)
         ON CONFLICT (organization_id, idempotency_key)
         WHERE deleted_at IS NULL AND idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          paymentDate,
          totalEquivalentUsd,
          paymentMethod,
          normalizedReference,
          body.notes ? String(body.notes) : 'Paiement anticipé locataire',
          tenantRow.name,
          receiptNumber,
          currency,
          amountUsd,
          amountCdf,
          exchangeRateUsed,
          exchangeRateDate,
          cdfEquivalentUsd,
          totalEquivalentUsd,
          this.context.organizationId(),
          idempotencyKey,
        ],
      );
      if (!payment.rows[0]) throw new ConflictException('Ce crédit locataire est déjà enregistré.');
      const credit = await client.query(
        `INSERT INTO tenant_credits
          (organization_id, tenant_id, lease_id, source_payment_id, currency, original_amount, remaining_amount,
           status, payment_date, reference, notes, idempotency_key, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6, 'AVAILABLE', $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          this.context.organizationId(),
          tenantId,
          leaseId,
          payment.rows[0].id,
          currency,
          amount,
          paymentDate,
          normalizedReference,
          body.notes ? String(body.notes) : null,
          idempotencyKey,
          this.context.userId() ?? 1,
        ],
      );
      let movement: Record<string, unknown> | null = null;
      let bankTransaction: Record<string, unknown> | null = null;
      if (paymentMethod === 'BANK') {
        const transactionType = await this.bankGuaranteeTransactionType(client, 'TENANT_CREDIT');
        bankTransaction = await this.createGuaranteeBankTransactionInTransaction(client, {
          bankAccount: bankAccount as { id: number; bank_name?: string | null; account_name?: string | null; currency: string },
          amount,
          currency,
          receiptNumber,
          reference: normalizedReference,
          createdBy: this.context.userId() ?? null,
          transactionType,
          sourceModule: 'TENANT_CREDITS',
          direction: 'IN',
          sourceEntityType: 'TENANT_CREDIT',
          sourceEntityId: Number(credit.rows[0].id),
          description: 'Crédit locataire / Paiement anticipé locataire',
          tenantName: tenantRow.name,
          leaseNumber: leaseId ?? null,
          unitNumber: null,
        });
      } else {
        movement = await this.createCashMovementInTransaction(client, {
          type: 'IN',
          category: 'TENANT_CREDIT',
          amount,
          movement_date: paymentDate,
          payment_id: payment.rows[0].id,
          tenant_id: tenantId,
          description: 'Paiement anticipé locataire',
          reference: normalizedReference,
          currency,
          exchange_rate_used: exchangeRateUsed,
          exchange_rate_date: exchangeRateDate,
          equivalent_usd: totalEquivalentUsd,
        });
        if (await this.columnExists('cash_movements', 'tenant_credit_id')) {
          await client.query(
            `UPDATE cash_movements
             SET tenant_credit_id = $1
             WHERE id = $2 AND organization_id = $3`,
            [credit.rows[0].id, movement?.id ?? null, this.context.organizationId()],
          );
        }
      }
      if (currency === 'USD' && leaseId) {
        await this.applyTenantCreditToOpenInvoicesInTransaction(client, {
          organizationId: this.context.organizationId(),
          creditId: Number(credit.rows[0].id),
          leaseId,
          tenantId,
          createdBy: this.context.userId() ?? null,
        });
        const refreshedCredit = await client.query(`SELECT * FROM tenant_credits WHERE id = $1`, [credit.rows[0].id]);
        if (refreshedCredit.rows[0]) credit.rows[0] = refreshedCredit.rows[0];
      }
      await client.query(
        `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
         VALUES ($1, $2, 'TENANT_CREDIT_CREATED', 'tenant_credits', $3, 'POST', '/api/tenant-credits', 201, $4)`,
        [
          this.context.organizationId(),
          this.context.userId() ?? null,
          String(credit.rows[0].id),
          JSON.stringify({ tenant_id: tenantId, lease_id: leaseId, source_payment_id: payment.rows[0].id, amount, currency }),
        ],
      );
      return {
        ...credit.rows[0],
        receipt_number: payment.rows[0].receipt_number,
        source_payment_id: payment.rows[0].id,
        cash_movement_id: movement?.id ?? null,
        cash_movement: movement,
        bank_transaction: bankTransaction,
      };
    });
    void this.sendTenantCreditReceiptIfEnabled(credit.id).catch((error) => {
      this.logger.error(
        `[TENANT_CREDIT] async receipt email failed creditId=${Number(credit.id)} organizationId=${this.context.organizationId()} message=${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return credit;
  }

  private async sendLeaseInvoiceEmailIfEnabled(invoice: Record<string, any>) {
    await this.communicationService.sendDocument({
      documentType: DocumentType.INVOICE,
      documentId: Number(invoice.id),
      message: 'Veuillez trouver ci-joint votre facture.',
      trigger: DocumentDeliveryTrigger.AUTO,
    });
  }

  private async sendTenantCreditReceiptIfEnabled(creditId: number) {
    await this.communicationService.sendDocument({
      documentType: DocumentType.TENANT_CREDIT_RECEIPT,
      documentId: creditId,
      message: 'Veuillez trouver ci-joint votre reçu de crédit locataire.',
      trigger: DocumentDeliveryTrigger.AUTO,
    });
  }

  private async ventilateCashTenantCreditAllocationInTransaction(client: PoolClient, args: {
    organizationId: number;
    tenantCreditId: number;
    invoiceId: number;
    amountApplied: number;
    createdBy?: number | null;
  }) {
    // Unified-cash tenants retain the full original credit receipt in main cash.
    if (args.organizationId === 1 || args.organizationId === 5) {
      return { syndic_amount: 0, skipped: true };
    }
    await this.ensureSyndicCashSchema(client);
    const sourceResult = await client.query(
      `SELECT tc.source_payment_id,
              tc.tenant_id,
              p.payment_method,
              p.payment_date::TEXT AS payment_date,
              p.reference,
              cm.id AS cash_movement_id,
              cm.amount::FLOAT AS cash_amount,
              cm.currency,
              cm.equivalent_usd::FLOAT AS cash_equivalent_usd,
              cm.exchange_rate_used::FLOAT AS exchange_rate_used,
              cm.exchange_rate_date::TEXT AS exchange_rate_date
       FROM tenant_credits tc
       JOIN payments p
         ON p.id = tc.source_payment_id
        AND p.organization_id = tc.organization_id
        AND p.deleted_at IS NULL
       JOIN cash_movements cm
         ON cm.organization_id = tc.organization_id
        AND (cm.tenant_credit_id = tc.id OR cm.payment_id = tc.source_payment_id)
        AND cm.deleted_at IS NULL
       WHERE tc.id = $1
         AND tc.organization_id = $2
         AND tc.deleted_at IS NULL
         AND p.payment_method IN ('CASH', 'MOBILE_MONEY')
       ORDER BY CASE WHEN cm.tenant_credit_id = tc.id THEN 0 ELSE 1 END, cm.id DESC
       LIMIT 1
       FOR UPDATE OF cm`,
      [args.tenantCreditId, args.organizationId],
    );
    const source = sourceResult.rows[0];
    if (!source) return { syndic_amount: 0, skipped: true };

    const invoiceResult = await client.query(
      `SELECT COALESCE(lines.total_amount, i.total, 0)::FLOAT AS invoice_amount,
              COALESCE(lines.syndic_amount, 0)::FLOAT AS syndic_amount
       FROM invoices i
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(ii.amount), 0) AS total_amount,
                COALESCE(SUM(
                  CASE
                    WHEN UPPER(TRIM(COALESCE(ii.item_type, ''))) = 'SYNDIC'
                      OR UPPER(TRIM(COALESCE(ii.description, ''))) LIKE 'SYNDIC%'
                    THEN ii.amount ELSE 0
                  END
                ), 0) AS syndic_amount
         FROM invoice_items ii
         WHERE ii.invoice_id = i.id
           AND ii.organization_id = i.organization_id
           AND ii.deleted_at IS NULL
       ) lines ON TRUE
       WHERE i.id = $1
         AND i.organization_id = $2
         AND i.deleted_at IS NULL`,
      [args.invoiceId, args.organizationId],
    );
    const invoice = requireRow(invoiceResult.rows[0], 'Invoice');
    const invoiceAmount = Number(invoice.invoice_amount ?? 0);
    const invoiceSyndicAmount = Number(invoice.syndic_amount ?? 0);
    const syndicRatio = invoiceAmount > 0
      ? Math.min(Math.max(invoiceSyndicAmount / invoiceAmount, 0), 1)
      : 0;
    const syndicAmount = Number((args.amountApplied * syndicRatio).toFixed(2));
    if (!(syndicAmount > 0)) return { syndic_amount: 0, skipped: true };
    if (Number(source.cash_amount ?? 0) < syndicAmount) {
      throw new ConflictException('La ventilation syndic dépasse le solde du mouvement de caisse source.');
    }

    const equivalentRatio = Number(source.cash_amount ?? 0) > 0
      ? Number(source.cash_equivalent_usd ?? 0) / Number(source.cash_amount)
      : 1;
    const syndicEquivalentUsd = Number((syndicAmount * equivalentRatio).toFixed(2));
    const breakdownEntry = {
      tenant_credit_id: args.tenantCreditId,
      invoice_id: args.invoiceId,
      allocated_amount: args.amountApplied,
      syndic_ratio: Number(syndicRatio.toFixed(8)),
      syndic_amount: syndicAmount,
    };

    await client.query(
      `UPDATE cash_movements
       SET amount = amount - $2,
           equivalent_usd = GREATEST(0, equivalent_usd - $3),
           description = 'Crédit locataire (hors syndic)'
       WHERE id = $1
         AND organization_id = $4
         AND deleted_at IS NULL`,
      [source.cash_movement_id, syndicAmount, syndicEquivalentUsd, args.organizationId],
    );
    await client.query(
      `INSERT INTO syndic_cash_movements (
         organization_id, type, movement_type, amount, currency, equivalent_usd,
         exchange_rate_used, exchange_rate_date, movement_date, payment_id, invoice_id,
         tenant_id, payment_method, treasury_location, reference, description,
         allocation_breakdown, created_by
       ) VALUES (
         $1, 'IN', 'SYNDIC_PAYMENT', $2, $3, $4,
         $5, $6, $7, $8, $9,
         $10, $11, 'MAIN_CASH', $12, 'Paiement syndic via crédit locataire',
         $13::JSONB, $14
       )
       ON CONFLICT (organization_id, payment_id, currency)
       WHERE payment_id IS NOT NULL AND deleted_at IS NULL
       DO UPDATE SET
         amount = syndic_cash_movements.amount + EXCLUDED.amount,
         equivalent_usd = syndic_cash_movements.equivalent_usd + EXCLUDED.equivalent_usd,
         invoice_id = EXCLUDED.invoice_id,
         allocation_breakdown = syndic_cash_movements.allocation_breakdown || EXCLUDED.allocation_breakdown`,
      [
        args.organizationId,
        syndicAmount,
        source.currency,
        syndicEquivalentUsd,
        source.exchange_rate_used ?? null,
        source.exchange_rate_date ?? null,
        source.payment_date,
        source.source_payment_id,
        args.invoiceId,
        source.tenant_id,
        source.payment_method,
        source.reference ?? null,
        JSON.stringify([breakdownEntry]),
        args.createdBy ?? null,
      ],
    );
    return { syndic_amount: syndicAmount, skipped: false };
  }

  async applyTenantCreditsToRentInvoiceInTransaction(client: PoolClient, args: {
    organizationId: number;
    invoiceId: number;
    leaseId: number | null;
    tenantId: number | null;
    createdBy?: number | null;
    /** Limite l'imputation à un seul crédit (imputation d'un crédit qui vient d'être enregistré). */
    onlyCreditId?: number | null;
  }) {
    if (!args.leaseId || !args.tenantId) {
      return { applied_total: 0, allocations: [] as Array<Record<string, unknown>> };
    }

    const invoiceResult = await client.query(
      `SELECT id, invoice_number, invoice_type, issue_date::TEXT AS issue_date, status, total
       FROM invoices
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [args.invoiceId, args.organizationId],
    );
    const invoice = requireRow(invoiceResult.rows[0], 'Invoice');
    if (String(invoice.invoice_type ?? '').toUpperCase() !== 'RENT') {
      return { applied_total: 0, allocations: [] as Array<Record<string, unknown>> };
    }
    if (['DRAFT', 'CANCELLED'].includes(String(invoice.status ?? '').toUpperCase())) {
      return { applied_total: 0, allocations: [] as Array<Record<string, unknown>> };
    }

    const credits = await client.query(
      `SELECT *
       FROM tenant_credits
       WHERE organization_id = $1
         AND lease_id = $2
         AND tenant_id = $3
         AND currency = 'USD'
         AND status IN ('AVAILABLE', 'PARTIALLY_USED')
         AND remaining_amount > 0
         AND deleted_at IS NULL
         AND ($4::INT IS NULL OR id = $4::INT)
       ORDER BY payment_date ASC, id ASC
       FOR UPDATE`,
      [args.organizationId, args.leaseId, args.tenantId, args.onlyCreditId ?? null],
    );

    // Montant restant dû : total moins ce qui a déjà été payé (0 pour une facture qui vient d'être créée).
    const paidResult = await client.query(
      `SELECT COALESCE(paid_amount, 0)::FLOAT AS paid_amount
       FROM invoice_payment_summary
       WHERE invoice_id = $1`,
      [args.invoiceId],
    );
    let remainingToApply = Number((Number(invoice.total ?? 0) - Number(paidResult.rows[0]?.paid_amount ?? 0)).toFixed(2));
    const allocations: Array<Record<string, unknown>> = [];

    for (const credit of credits.rows) {
      if (remainingToApply <= 0) break;
      const duplicate = await client.query(
        `SELECT 1
         FROM tenant_credit_allocations
         WHERE organization_id = $1
           AND tenant_credit_id = $2
           AND invoice_id = $3
           AND deleted_at IS NULL
         LIMIT 1`,
        [args.organizationId, credit.id, args.invoiceId],
      );
      if (duplicate.rows[0]) {
        continue;
      }

      const available = Number(credit.remaining_amount ?? 0);
      if (!(available > 0)) continue;
      const amountApplied = Number(Math.min(available, remainingToApply).toFixed(2));
      if (!(amountApplied > 0)) continue;

      const paymentReference = `CREDIT-ALLOC-${credit.id}-${args.invoiceId}`;
      const idempotencyKey = `TENANT_CREDIT_ALLOCATION:${args.organizationId}:${credit.id}:${args.invoiceId}`;
      const paymentResult = await client.query(
        `INSERT INTO payments
          (invoice_id, payment_date, amount, payment_method, reference, notes, payer_name, receipt_number,
           currency, amount_usd, amount_cdf, exchange_rate_used, exchange_rate_date, cdf_equivalent_usd, total_equivalent_usd,
           organization_id, payment_type, idempotency_key)
         VALUES
          ($1, $2, $3, 'TENANT_CREDIT', $4, $5, $6, NULL,
           'USD', $3, 0, NULL, NULL, 0, $3,
           $7, 'TENANT_CREDIT_ALLOCATION', $8)
         ON CONFLICT (organization_id, idempotency_key)
         WHERE deleted_at IS NULL AND idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          args.invoiceId,
          args.onlyCreditId && String(credit.payment_date).slice(0, 10) > String(invoice.issue_date).slice(0, 10)
            ? String(credit.payment_date).slice(0, 10)
            : String(invoice.issue_date).slice(0, 10),
          amountApplied,
          paymentReference,
          'Paiement par crédit locataire',
          credit.reference ?? `Crédit locataire #${credit.id}`,
          args.organizationId,
          idempotencyKey,
        ],
      );

      const payment =
        paymentResult.rows[0]
        ?? (
          await client.query(
            `SELECT *
             FROM payments
             WHERE organization_id = $1
               AND idempotency_key = $2
               AND deleted_at IS NULL
             LIMIT 1`,
            [args.organizationId, idempotencyKey],
          )
        ).rows[0];
      if (!payment) {
        throw new ConflictException('Impossible de créer le paiement d’affectation du crédit locataire.');
      }

      await client.query(
        `INSERT INTO payment_allocations (organization_id, payment_id, invoice_id, amount)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [args.organizationId, payment.id, args.invoiceId, amountApplied],
      );
      const allocationInsert = await client.query(
        `INSERT INTO tenant_credit_allocations
          (organization_id, tenant_credit_id, invoice_id, payment_id, amount_applied, currency, created_by)
         VALUES ($1, $2, $3, $4, $5, 'USD', $6)
         ON CONFLICT (organization_id, tenant_credit_id, invoice_id)
         WHERE deleted_at IS NULL
         DO NOTHING
         RETURNING id`,
        [args.organizationId, credit.id, args.invoiceId, payment.id, amountApplied, args.createdBy ?? null],
      );
      if (allocationInsert.rows[0]) {
        await this.ventilateCashTenantCreditAllocationInTransaction(client, {
          organizationId: args.organizationId,
          tenantCreditId: Number(credit.id),
          invoiceId: args.invoiceId,
          amountApplied,
          createdBy: args.createdBy ?? null,
        });
      }

      const remainingAmount = Number((available - amountApplied).toFixed(2));
      const nextStatus = remainingAmount <= 0 ? 'USED' : 'PARTIALLY_USED';
      await client.query(
        `UPDATE tenant_credits
         SET remaining_amount = $2,
             status = $3,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $4`,
        [credit.id, remainingAmount, nextStatus, args.organizationId],
      );
      await client.query(
        `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
         VALUES ($1, $2, 'TENANT_CREDIT_APPLIED', 'tenant_credits', $3, 'POST', $4, 200, $5)`,
        [
          args.organizationId,
          args.createdBy ?? null,
          String(credit.id),
          `/api/invoices/${args.invoiceId}/tenant-credit-allocation`,
          JSON.stringify({
            invoice_id: args.invoiceId,
            payment_id: payment.id,
            tenant_credit_allocation_amount: amountApplied,
            invoice_number: invoice.invoice_number,
          }),
        ],
      );

      allocations.push({
        tenant_credit_id: credit.id,
        payment_id: payment.id,
        invoice_id: args.invoiceId,
        amount_applied: amountApplied,
        currency: 'USD',
      });
      remainingToApply = Number((remainingToApply - amountApplied).toFixed(2));
    }

    await this.refreshInvoiceStatusInTransaction(client, args.organizationId, args.invoiceId);
    return {
      applied_total: allocations.reduce((sum, allocation) => sum + Number(allocation.amount_applied ?? 0), 0),
      allocations,
    };
  }

  /**
   * Impute un crédit locataire qui vient d'être enregistré aux factures de loyer encore ouvertes
   * du même bail (les plus anciennes d'abord). Le reliquat éventuel reste disponible pour les factures futures.
   */
  async applyTenantCreditToOpenInvoicesInTransaction(client: PoolClient, args: {
    organizationId: number;
    creditId: number;
    leaseId: number | null;
    tenantId: number;
    createdBy?: number | null;
  }) {
    if (!args.leaseId) return { applied_total: 0, invoices: [] as number[] };
    const open = await client.query(
      `SELECT id
       FROM invoices
       WHERE organization_id = $1
         AND lease_id = $2
         AND tenant_id = $3
         AND invoice_type = 'RENT'
         AND deleted_at IS NULL
         AND status IN ('UNPAID', 'PARTIAL')
       ORDER BY issue_date ASC, id ASC`,
      [args.organizationId, args.leaseId, args.tenantId],
    );
    let appliedTotal = 0;
    const invoices: number[] = [];
    for (const row of open.rows) {
      const result = await this.applyTenantCreditsToRentInvoiceInTransaction(client, {
        organizationId: args.organizationId,
        invoiceId: Number(row.id),
        leaseId: args.leaseId,
        tenantId: args.tenantId,
        createdBy: args.createdBy ?? null,
        onlyCreditId: args.creditId,
      });
      if (result.applied_total > 0) {
        appliedTotal += result.applied_total;
        invoices.push(Number(row.id));
      }
    }
    return { applied_total: appliedTotal, invoices };
  }

  async updateTenantCredit(id: number, body: Record<string, unknown>) {
    await this.ensureTenantCreditRefundSchema();
    if (!this.hasPermission('tenant_credits.update')) {
      throw new ForbiddenException('Permission de correction de crédit locataire requise.');
    }
    const updatedId = await this.db.transaction(async (client) => {
      return this.updateTenantCreditInTransaction(client, id, body);
    });
    return this.tenantCreditDetail(updatedId);
  }

  async refundTenantCredit(id: number, body: Record<string, unknown>) {
    await this.ensureTenantCreditRefundSchema();
    if (!this.hasPermission('tenant_credits.refund')) {
      throw new ForbiddenException('Permission de remboursement de crédit locataire requise.');
    }
    return this.db.transaction(async (client) => {
      return this.refundTenantCreditInTransaction(client, id, body, false);
    });
  }

  async cancelTenantCredit(id: number, body: Record<string, unknown>) {
    await this.ensureTenantCreditRefundSchema();
    if (!this.hasPermission('tenant_credits.cancel')) {
      throw new ForbiddenException('Permission d annulation de crédit locataire requise.');
    }
    return this.db.transaction(async (client) => {
      return this.refundTenantCreditInTransaction(client, id, body, true);
    });
  }

  async leaseTenantCreditSummary(leaseId: number) {
    if (!(await this.tableExists('tenant_credits'))) return { total_usd: 0, total_cdf: 0, credits: [] };
    const { rows } = await this.db.query(
      `SELECT tc.id, tc.currency, tc.remaining_amount, tc.original_amount, tc.status, tc.payment_date,
              tc.source_payment_id, p.receipt_number
       FROM tenant_credits tc
       JOIN payments p ON p.id = tc.source_payment_id AND p.organization_id = tc.organization_id AND p.deleted_at IS NULL
       WHERE tc.lease_id = $1
         AND tc.organization_id = $2
         AND tc.deleted_at IS NULL
       ORDER BY tc.payment_date DESC, tc.id DESC`,
      [leaseId, this.context.organizationId()],
    );
    const availableCredits = rows.filter((row) => ['AVAILABLE', 'PARTIALLY_USED'].includes(String(row.status ?? '').toUpperCase()) && Number(row.remaining_amount ?? 0) > 0);
    return {
      total_usd: availableCredits.filter((row) => row.currency === 'USD').reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0),
      total_cdf: availableCredits.filter((row) => row.currency === 'CDF').reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0),
      used_usd: rows.filter((row) => row.currency === 'USD').reduce((sum, row) => sum + Number((row.original_amount ?? 0) - (row.remaining_amount ?? 0)), 0),
      used_cdf: rows.filter((row) => row.currency === 'CDF').reduce((sum, row) => sum + Number((row.original_amount ?? 0) - (row.remaining_amount ?? 0)), 0),
      history_count: rows.length,
      credits: availableCredits,
    };
  }

  private async ensureTenantCreditSchema() {
    if (!(await this.tableExists('tenant_credits'))) {
      throw new BadRequestException('Le module des crédits locataires n’est pas encore configuré.');
    }
  }

  private async ensureTenantCreditRefundSchema() {
    await this.ensureTenantCreditSchema();
    if (!(await this.tableExists('tenant_credit_refunds'))) {
      throw new BadRequestException('Le module de remboursement des crédits locataires n est pas encore configuré.');
    }
  }

  private hasPermission(permission: string) {
    const permissions = this.context.user()?.permissions ?? [];
    return permissions.includes('*') || permissions.includes(permission);
  }

  private async softDeleteFinanceRows(
    client: PoolClient,
    tableName: 'payments' | 'payment_allocations' | 'cash_movements' | 'guarantee_cash_movements' | 'syndic_cash_movements' | 'maintenance_expenses',
    keyColumn: 'id' | 'payment_id',
    value: number,
    reason: string,
  ) {
    const supportsDeletionReason = await this.columnExists(tableName, 'deletion_reason');
    const assignments = ['deleted_at = NOW()', 'deleted_by = $2'];
    const params: unknown[] = [value, this.context.userId() ?? null, this.context.organizationId()];
    if (supportsDeletionReason) {
      params.splice(2, 0, reason);
      assignments.push('deletion_reason = $3');
    }
    const organizationParam = supportsDeletionReason ? 4 : 3;
    await client.query(
      `UPDATE ${tableName}
       SET ${assignments.join(', ')}
       WHERE ${keyColumn} = $1
         AND organization_id = $${organizationParam}
         AND deleted_at IS NULL`,
      params,
    );
  }

  private async trashPaymentInTransaction(
    client: PoolClient,
    paymentId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const paymentResult = await client.query(
      `SELECT id, payment_type, lease_guarantee_id, deleted_at, invoice_id
       FROM payments
       WHERE id = $1
         AND organization_id = $2
       FOR UPDATE`,
      [paymentId, this.context.organizationId()],
    );
    const payment = requireRow(paymentResult.rows[0], 'Payment') as Record<string, unknown>;
    if (payment.deleted_at) {
      throw new ConflictException('Ce paiement est déjà dans la corbeille.');
    }

    const allocations = await client.query(
      `SELECT invoice_id
       FROM payment_allocations
       WHERE payment_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [paymentId, this.context.organizationId()],
    );

    await this.softDeleteFinanceRows(client, 'cash_movements', 'payment_id', paymentId, reason);
    await this.softDeleteFinanceRows(client, 'guarantee_cash_movements', 'payment_id', paymentId, reason);
    if (await this.tableExists('syndic_cash_movements')) {
      await this.softDeleteFinanceRows(client, 'syndic_cash_movements', 'payment_id', paymentId, reason);
    }
    await this.softDeleteFinanceRows(client, 'payment_allocations', 'payment_id', paymentId, reason);
    await this.softDeleteFinanceRows(client, 'payments', 'id', paymentId, reason);

    const invoiceIds = Array.from(
      new Set(
        [
          Number(payment.invoice_id ?? 0),
          ...allocations.rows.map((row) => Number(row.invoice_id ?? 0)),
        ].filter((invoiceId) => invoiceId > 0),
      ),
    );

    for (const invoiceId of invoiceIds) {
      await this.refreshInvoiceStatusInTransaction(client, this.context.organizationId(), invoiceId);
    }

    if (String(payment.payment_type ?? '').toUpperCase() === 'GUARANTEE' && payment.lease_guarantee_id) {
      await this.recalculateLeaseGuaranteeFromActiveRows(client, Number(payment.lease_guarantee_id));
    }

    await this.writeFinanceTrashAudit(
      client,
      options?.auditAction ?? 'PAYMENT_MOVED_TO_TRASH',
      options?.auditResource ?? 'payments',
      options?.auditResourceId ?? String(paymentId),
      {
        reason,
        payment_id: paymentId,
        payment_type: payment.payment_type ?? 'INVOICE',
        invoice_ids: invoiceIds,
        lease_guarantee_id: Number(payment.lease_guarantee_id ?? 0) || null,
        source_movement_id: options?.sourceMovementId ?? null,
      },
    );

    return {
      deleted: true,
      payment_id: paymentId,
      payment_type: String(payment.payment_type ?? 'INVOICE'),
      invoice_ids: invoiceIds,
      lease_guarantee_id: Number(payment.lease_guarantee_id ?? 0) || null,
    };
  }

  private async recalculateLeaseGuaranteeFromActiveRows(client: PoolClient, leaseGuaranteeId: number) {
    const guaranteeResult = await client.query(
      `SELECT id, lease_id, amount, payment_date
       FROM lease_guarantees
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [leaseGuaranteeId, this.context.organizationId()],
    );
    const guarantee = requireRow(guaranteeResult.rows[0], 'Lease guarantee') as Record<string, unknown>;
    const receipts = await client.query(
      `SELECT COALESCE(SUM(total_equivalent_usd), 0)::NUMERIC(12,2) AS total
       FROM payments
       WHERE organization_id = $1
         AND lease_guarantee_id = $2
         AND payment_type = 'GUARANTEE'
         AND deleted_at IS NULL`,
      [this.context.organizationId(), leaseGuaranteeId],
    );
    const refunds = await client.query(
      `SELECT COALESCE(SUM(COALESCE(equivalent_usd, amount)), 0)::NUMERIC(12,2) AS total
       FROM guarantee_cash_movements
       WHERE organization_id = $1
         AND lease_guarantee_id = $2
         AND movement_type = 'GARANTY_REFUND'
         AND type = 'OUT'
         AND deleted_at IS NULL`,
      [this.context.organizationId(), leaseGuaranteeId],
    );
    const amount = Number(guarantee.amount ?? 0);
    const paidAmount = Math.max(Number(receipts.rows[0]?.total ?? 0) - Number(refunds.rows[0]?.total ?? 0), 0);
    const status = paidAmount >= amount && amount > 0
      ? 'PAID'
      : paidAmount > 0
        ? 'PARTIAL'
        : 'NOT_PAID';
    await this.upsertLeaseGuarantee(client, Number(guarantee.lease_id), {
      amount,
      paid_amount: paidAmount,
      payment_date: paidAmount > 0 ? (guarantee.payment_date ?? null) : null,
      status,
    });
  }

  async trashedShareholderPayoutLines() {
    await this.ensureShareholderSchema();
    const { rows } = await this.db.query(
      `SELECT spl.id,
              spl.batch_id,
              spl.shareholder_id,
              spl.amount,
              spl.currency,
              spl.payment_method,
              spl.reference,
              spl.receipt_number,
              spl.cash_movement_id,
              spl.guarantee_cash_movement_id,
              spl.deleted_at,
              spl.deletion_reason,
              COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''), u.email) AS deleted_by_name,
              spb.reference AS batch_reference,
              spb.source_register,
              sh.display_name AS shareholder_name
       FROM shareholder_payout_lines spl
       JOIN shareholder_payout_batches spb ON spb.id = spl.batch_id AND spb.organization_id = spl.organization_id
       JOIN shareholders sh ON sh.id = spl.shareholder_id AND sh.organization_id = spl.organization_id
       LEFT JOIN app_users u ON u.id = spl.deleted_by
       WHERE spl.organization_id = $1
         AND spl.deleted_at IS NOT NULL
       ORDER BY spl.deleted_at DESC, spl.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  private async trashShareholderPayoutInTransaction(
    client: PoolClient,
    payoutLineId: number,
    reason: string,
    options?: {
      auditAction?: string;
      auditResource?: string;
      auditResourceId?: string;
      sourceMovementId?: number | null;
    },
  ) {
    const trace = (step: string, status: 'START' | 'OK' | 'FAIL', extra = '') => {
      this.logger.log(
        `shareholder payout trash ${step} ${status} | payoutLineId=${payoutLineId} organizationId=${this.context.organizationId()} sourceMovementId=${options?.sourceMovementId ?? null}${extra ? ` ${extra}` : ''}`,
      );
    };
    const logPgError = (error: unknown) => {
      const pgError = error as {
        code?: string;
        detail?: string;
        constraint?: string;
        table?: string;
        column?: string;
      };
      this.logger.error(
        `shareholder payout trash error | payoutLineId=${payoutLineId} organizationId=${this.context.organizationId()} message=${error instanceof Error ? error.message : String(error)} pgCode=${pgError?.code ?? null} pgDetail=${pgError?.detail ?? null} pgConstraint=${pgError?.constraint ?? null} pgTable=${pgError?.table ?? null} pgColumn=${pgError?.column ?? null}`,
        error instanceof Error ? error.stack : undefined,
      );
    };

    let line: Record<string, unknown>;
    let cashMovementId: number | null = null;
    let guaranteeCashMovementId: number | null = null;
    let remainingLineCount = 0;
    let remainingTotalAmount = 0;
    let nextBatchStatus: 'VALIDATED' | 'CANCELLED' = 'VALIDATED';
    let shareholderTotals: { rows: Array<{ total_usd?: number; total_cdf?: number; payout_count?: number }> } = { rows: [] };

    try {
      trace('entry', 'START');
      trace('payout line read', 'START');
      const lineResult = await client.query(
        `SELECT spl.id,
                spl.batch_id,
                spl.shareholder_id,
                spl.amount,
                spl.currency,
                spl.reference,
                spl.receipt_number,
                spl.cash_movement_id,
                spl.guarantee_cash_movement_id,
                spl.bank_transaction_id,
                spl.deleted_at,
                spb.reference AS batch_reference,
                spb.source_register,
                spb.status AS batch_status,
                spb.deleted_at AS batch_deleted_at,
                sh.display_name AS shareholder_name
         FROM shareholder_payout_lines spl
         JOIN shareholder_payout_batches spb ON spb.id = spl.batch_id AND spb.organization_id = spl.organization_id
         JOIN shareholders sh ON sh.id = spl.shareholder_id AND sh.organization_id = spl.organization_id
         WHERE spl.id = $1
           AND spl.organization_id = $2
         FOR UPDATE`,
        [payoutLineId, this.context.organizationId()],
      );
      trace('payout line read', 'OK', `payoutFound=${Boolean(lineResult.rows[0])}`);
      line = requireRow(lineResult.rows[0], 'Shareholder payout') as Record<string, unknown>;

      trace('batch read', 'OK', `batchId=${Number(line.batch_id)} batchDeleted=${Boolean(line.batch_deleted_at)}`);
      trace('shareholder read', 'OK', `shareholderId=${Number(line.shareholder_id)}`);

      if (line.deleted_at) {
        trace('payout line validation', 'FAIL', 'reason=already_in_trash');
        throw new ConflictException('Ce remboursement actionnaire est déjà dans la corbeille.');
      }
      if (line.batch_deleted_at) {
        trace('batch validation', 'FAIL', 'reason=batch_already_in_trash');
        throw new ConflictException('Le lot de remboursement actionnaire est déjà dans la corbeille.');
      }
      if (line.bank_transaction_id) {
        trace('bank transaction validation', 'FAIL', 'reason=bank_transaction_linked');
        throw new ConflictException(
          'Ce remboursement actionnaire bancaire ne peut pas encore être supprimé automatiquement depuis ce workflow.',
        );
      }

      cashMovementId = Number(line.cash_movement_id ?? 0) || null;
      guaranteeCashMovementId = Number(line.guarantee_cash_movement_id ?? 0) || null;
      if (cashMovementId) {
        trace('cash_movements soft delete', 'START', `cashMovementId=${cashMovementId}`);
        await this.softDeleteFinanceRows(client, 'cash_movements', 'id', cashMovementId, reason);
        trace('cash_movements soft delete', 'OK', `cashMovementId=${cashMovementId}`);
      } else {
        trace('cash_movements soft delete', 'OK', 'cashMovementId=null');
      }
      if (guaranteeCashMovementId) {
        trace('guarantee_cash_movements soft delete', 'START', `guaranteeCashMovementId=${guaranteeCashMovementId}`);
        await this.softDeleteFinanceRows(client, 'guarantee_cash_movements', 'id', guaranteeCashMovementId, reason);
        trace('guarantee_cash_movements soft delete', 'OK', `guaranteeCashMovementId=${guaranteeCashMovementId}`);
      } else {
        trace('guarantee_cash_movements soft delete', 'OK', 'guaranteeCashMovementId=null');
      }

      trace('shareholder_payout_lines update', 'START');
      await client.query(
        `UPDATE shareholder_payout_lines
         SET deleted_at = NOW(),
             deleted_by = $2,
             deletion_reason = $3
         WHERE id = $1
           AND organization_id = $4
           AND deleted_at IS NULL`,
        [payoutLineId, this.context.userId() ?? null, reason, this.context.organizationId()],
      );
      trace('shareholder_payout_lines update', 'OK');

      trace('batch recalculation', 'START');
      const remainingResult = await client.query(
        `SELECT COUNT(*)::INT AS line_count,
                COALESCE(SUM(amount), 0)::NUMERIC(14,2) AS total_amount
         FROM shareholder_payout_lines
         WHERE organization_id = $1
           AND batch_id = $2
           AND deleted_at IS NULL`,
        [this.context.organizationId(), Number(line.batch_id)],
      );
      remainingLineCount = Number(remainingResult.rows[0]?.line_count ?? 0);
      remainingTotalAmount = Number(remainingResult.rows[0]?.total_amount ?? 0);
      nextBatchStatus = remainingLineCount > 0 ? 'VALIDATED' : 'CANCELLED';

      if (remainingLineCount > 0) {
        trace('batch recalculation', 'OK', `remainingLineCount=${remainingLineCount} totalAmount=${remainingTotalAmount} status=${nextBatchStatus}`);
        trace('shareholder_payout_batches update', 'START');
        await client.query(
          `UPDATE shareholder_payout_batches
           SET total_amount = $3,
               beneficiary_count = $4,
               status = $5
           WHERE id = $1
             AND organization_id = $2`,
          [Number(line.batch_id), this.context.organizationId(), remainingTotalAmount, remainingLineCount, nextBatchStatus],
        );
        trace('shareholder_payout_batches update', 'OK', `remainingLineCount=${remainingLineCount}`);
      } else {
        trace('batch recalculation', 'OK', `remainingLineCount=0 totalAmount=0 status=${nextBatchStatus}`);
        trace('shareholder_payout_batches update', 'START');
        await client.query(
          `UPDATE shareholder_payout_batches
           SET total_amount = 0,
               beneficiary_count = 0,
               status = $3,
               deleted_at = NOW(),
               deleted_by = $4,
               deletion_reason = $5
           WHERE id = $1
             AND organization_id = $2`,
          [Number(line.batch_id), this.context.organizationId(), nextBatchStatus, this.context.userId() ?? null, reason],
        );
        trace('shareholder_payout_batches update', 'OK', 'batchMarkedDeleted=true');
      }

      trace('shareholder totals recalculation', 'START');
      const shareholderTotalsResult = await client.query(
        `SELECT COALESCE(SUM(CASE WHEN spb.status = 'VALIDATED' AND spl.currency = 'USD' THEN spl.amount ELSE 0 END), 0)::NUMERIC(14,2) AS total_usd,
                COALESCE(SUM(CASE WHEN spb.status = 'VALIDATED' AND spl.currency = 'CDF' THEN spl.amount ELSE 0 END), 0)::NUMERIC(14,2) AS total_cdf,
                COUNT(*) FILTER (WHERE spb.status = 'VALIDATED')::INT AS payout_count
         FROM shareholder_payout_lines spl
         JOIN shareholder_payout_batches spb ON spb.id = spl.batch_id AND spb.organization_id = spl.organization_id
         WHERE spl.organization_id = $1
           AND spl.shareholder_id = $2
           AND spl.deleted_at IS NULL
           AND spb.deleted_at IS NULL`,
        [this.context.organizationId(), Number(line.shareholder_id)],
      );
      shareholderTotals = shareholderTotalsResult;
      trace(
        'shareholder totals recalculation',
        'OK',
        `totalUsd=${Number(shareholderTotals.rows[0]?.total_usd ?? 0)} totalCdf=${Number(shareholderTotals.rows[0]?.total_cdf ?? 0)} payoutCount=${Number(shareholderTotals.rows[0]?.payout_count ?? 0)}`,
      );

      trace('audit', 'START');
      await this.writeFinanceTrashAudit(
        client,
        options?.auditAction ?? 'SHAREHOLDER_PAYOUT_MOVED_TO_TRASH',
        options?.auditResource ?? 'shareholder_payouts',
        options?.auditResourceId ?? String(payoutLineId),
        {
          reason,
          shareholder_payout_line_id: payoutLineId,
          shareholder_id: Number(line.shareholder_id),
          shareholder_name: line.shareholder_name ?? null,
          shareholder_batch_id: Number(line.batch_id),
          batch_reference: line.batch_reference ?? null,
          source_register: line.source_register ?? null,
          amount: Number(line.amount ?? 0),
          currency: String(line.currency ?? 'USD'),
          receipt_number: line.receipt_number ?? null,
          cash_movement_id: cashMovementId,
          guarantee_cash_movement_id: guaranteeCashMovementId,
          source_movement_id: options?.sourceMovementId ?? cashMovementId ?? guaranteeCashMovementId,
          remaining_batch_lines: remainingLineCount,
          batch_total_amount: remainingTotalAmount,
          batch_status: nextBatchStatus,
          shareholder_total_usd: Number(shareholderTotals.rows[0]?.total_usd ?? 0),
          shareholder_total_cdf: Number(shareholderTotals.rows[0]?.total_cdf ?? 0),
          shareholder_payout_count: Number(shareholderTotals.rows[0]?.payout_count ?? 0),
        },
      );
      trace('audit', 'OK');

      trace('return payload', 'OK');
      return {
        deleted: true,
        shareholder_payout_line_id: payoutLineId,
        batch_id: Number(line.batch_id),
        shareholder_id: Number(line.shareholder_id),
        remaining_batch_lines: remainingLineCount,
        batch_deleted: remainingLineCount === 0,
        batch_status: nextBatchStatus,
        shareholder_total_usd: Number(shareholderTotals.rows[0]?.total_usd ?? 0),
        shareholder_total_cdf: Number(shareholderTotals.rows[0]?.total_cdf ?? 0),
        shareholder_payout_count: Number(shareholderTotals.rows[0]?.payout_count ?? 0),
      };
    } catch (error) {
      trace('workflow', 'FAIL', `step=exception`);
      this.logShareholderPayoutTrashError('workflow', payoutLineId, error);
      throw error;
    }
  }

  private logShareholderPayoutTrashError(stage: string, payoutLineId: number, error: unknown) {
    const pgError = error as {
      code?: string;
      detail?: string;
      constraint?: string;
      table?: string;
      column?: string;
    };
    this.logger.error(
      `shareholder payout trash ${stage} error | payoutLineId=${payoutLineId} organizationId=${this.context.organizationId()} message=${error instanceof Error ? error.message : String(error)} pgCode=${pgError?.code ?? null} pgDetail=${pgError?.detail ?? null} pgConstraint=${pgError?.constraint ?? null} pgTable=${pgError?.table ?? null} pgColumn=${pgError?.column ?? null}`,
      error instanceof Error ? error.stack : undefined,
    );
  }

  private async writeFinanceTrashAudit(
    client: PoolClient,
    action: string,
    resource: string,
    resourceId: string,
    metadata: Record<string, unknown>,
  ) {
    await client.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, $3, $4, $5, 'DELETE', $6, 200, $7::JSONB)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        action,
        resource,
        resourceId,
        `/api/${resource}/${resourceId}`,
        JSON.stringify(metadata),
      ],
    );
  }

  private async ensureShareholderSchema() {
    if (!(await this.hasShareholderPayoutSchema())) {
      throw new BadRequestException('Le module des actionnaires n est pas encore configuré.');
    }
  }

  private async hasShareholderPayoutSchema() {
    return (await this.tableExists('shareholders'))
      && (await this.tableExists('shareholder_payout_batches'))
      && (await this.tableExists('shareholder_payout_lines'));
  }

  private assertShareholderPayoutPermission(sourceRegister: 'MAIN_CASH' | 'GUARANTEE_CASH' | 'BANK') {
    if (sourceRegister === 'GUARANTEE_CASH') {
      if (!this.hasPermission('shareholder_payouts.from_guarantee_cash')) {
        throw new ForbiddenException('Permission requise pour utiliser la caisse des garanties locatives.');
      }
      return;
    }
    if (sourceRegister === 'BANK') {
      if (!this.hasPermission('shareholder_payouts.from_bank')) {
        throw new ForbiddenException('Permission requise pour utiliser la banque comme source de remboursement actionnaire.');
      }
      return;
    }
    if (!this.hasPermission('shareholder_payouts.create')) {
      throw new ForbiddenException('Permission requise pour valider un remboursement actionnaire.');
    }
  }

  private async shareholderBankAccounts() {
    await this.ensureBankSchema();
    const { rows } = await this.db.query(
      `SELECT ba.*,
              COALESCE(tx.total_in, 0)::NUMERIC(14,2) AS total_in,
              COALESCE(tx.total_out, 0)::NUMERIC(14,2) AS total_out,
              COALESCE(tx.current_balance, 0)::NUMERIC(14,2) AS current_balance,
              COALESCE(tx.transaction_count, 0)::INT AS transaction_count
       FROM bank_accounts ba
       LEFT JOIN (
         SELECT bt.bank_account_id,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE 0 END) AS total_in,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'OUT' THEN bt.amount ELSE 0 END) AS total_out,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE -bt.amount END) AS current_balance,
                COUNT(*) FILTER (WHERE bt.status = 'VALIDATED') AS transaction_count
         FROM bank_transactions bt
         WHERE bt.organization_id = $1
         GROUP BY bt.bank_account_id
       ) tx ON tx.bank_account_id = ba.id
       WHERE ba.organization_id = $1
         AND ba.deleted_at IS NULL
         AND ba.status = 'ACTIVE'
       ORDER BY ba.bank_name ASC, ba.account_name ASC, ba.id DESC`,
      [this.context.organizationId()],
    );
    return rows;
  }

  private shareholderBankBalances(bankAccounts: Array<Record<string, unknown>>) {
    const balances: Record<string, number> = { USD: 0, CDF: 0 };
    for (const account of bankAccounts) {
      const currency = String(account.currency ?? 'USD').toUpperCase();
      balances[currency] = Number((balances[currency] ?? 0) + Number(account.current_balance ?? 0));
    }
    return balances;
  }

  private assertTreasuryTransferPermission(transferType: 'CASH_TO_BANK' | 'BANK_TO_CASH' | 'BANK_TO_BANK') {
    if (!this.hasPermission('treasury_transfers.create')) {
      throw new ForbiddenException('Permission requise pour créer un transfert interne.');
    }
    if (transferType === 'CASH_TO_BANK' && !this.hasPermission('treasury_transfers.from_cash')) {
      throw new ForbiddenException('Permission requise pour déposer la caisse en banque.');
    }
    if (transferType === 'BANK_TO_CASH' && !this.hasPermission('treasury_transfers.from_bank')) {
      throw new ForbiddenException('Permission requise pour retirer un compte bancaire vers la caisse.');
    }
    if (transferType === 'BANK_TO_BANK' && !this.hasPermission('treasury_transfers.bank_to_bank')) {
      throw new ForbiddenException('Permission requise pour virer entre comptes bancaires.');
    }
  }

  private async treasuryCashBalances() {
    const session = await this.db.query(
      `SELECT id, opening_balance
       FROM cash_sessions
       WHERE organization_id = $1
         AND status = 'OPEN'
         AND deleted_at IS NULL
       ORDER BY opened_at DESC
       LIMIT 1`,
      [this.context.organizationId()],
    );
    const openSession = session.rows[0];
    const balances: Record<string, number> = { USD: 0, CDF: 0 };
    if (!openSession) return balances;
    const supportsCurrency = await this.columnExists('cash_movements', 'currency');
    const totals = await this.db.query(
      supportsCurrency
        ? `SELECT COALESCE(currency, 'USD') AS currency,
                  COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END), 0)::NUMERIC(14,2) AS balance
           FROM cash_movements
           WHERE organization_id = $1
             AND cash_session_id = $2
             AND deleted_at IS NULL
             AND category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')
           GROUP BY COALESCE(currency, 'USD')`
        : `SELECT 'USD' AS currency,
                  COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END), 0)::NUMERIC(14,2) AS balance
           FROM cash_movements
           WHERE organization_id = $1
             AND cash_session_id = $2
             AND deleted_at IS NULL
             AND category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')`,
      [this.context.organizationId(), openSession.id],
    );
    balances.USD = Number(openSession.opening_balance ?? 0);
    for (const row of totals.rows) {
      const currency = String(row.currency ?? 'USD').toUpperCase();
      balances[currency] = Number((balances[currency] ?? 0) + Number(row.balance ?? 0));
    }
    return balances;
  }

  private async openCashSessionForTreasury(client: PoolClient) {
    const { rows } = await client.query(
      `SELECT id, status, opened_at, opening_balance
       FROM cash_sessions
       WHERE organization_id = $1
         AND status = 'OPEN'
         AND deleted_at IS NULL
       ORDER BY opened_at DESC
       LIMIT 1
       FOR UPDATE`,
      [this.context.organizationId()],
    );
    return requireRow(rows[0], 'Cash session');
  }

  private async treasuryCashBalanceForCurrency(client: PoolClient, sessionId: number, currency: string, openingBalance: number) {
    const normalizedCurrency = String(currency ?? 'USD').toUpperCase();
    const { rows } = await client.query(
      `SELECT COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END), 0)::NUMERIC(14,2) AS balance
       FROM cash_movements
       WHERE organization_id = $1
         AND cash_session_id = $2
         AND deleted_at IS NULL
         AND category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')`,
      [this.context.organizationId(), sessionId],
    );
    const base = normalizedCurrency === 'USD' ? Number(openingBalance ?? 0) : 0;
    return Number((base + Number(rows[0]?.balance ?? 0)).toFixed(2));
  }

  private async validateBankAccountForTreasuryTransfer(
    client: PoolClient,
    bankAccountId: number | null,
    currency: string,
    options: { role: 'source' | 'destination'; forUpdate?: boolean },
  ) {
    const accountId = Number(bankAccountId ?? 0);
    if (!accountId) {
      throw new BadRequestException(
        options.role === 'source'
          ? 'Le compte bancaire source est obligatoire.'
          : 'Le compte bancaire de destination est obligatoire.',
      );
    }
    if (options.forUpdate) {
      await client.query(
        `SELECT id
         FROM bank_accounts
         WHERE id = $2
           AND organization_id = $1
           AND deleted_at IS NULL
         FOR UPDATE`,
        [this.context.organizationId(), accountId],
      );
    }
    const { rows } = await client.query(
      `SELECT ba.*,
              COALESCE(tx.current_balance, 0)::NUMERIC(14,2) AS current_balance
       FROM bank_accounts ba
       LEFT JOIN (
         SELECT bt.bank_account_id,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE -bt.amount END) AS current_balance
         FROM bank_transactions bt
         WHERE bt.organization_id = $1
         GROUP BY bt.bank_account_id
       ) tx ON tx.bank_account_id = ba.id
       WHERE ba.id = $2
         AND ba.organization_id = $1
         AND ba.deleted_at IS NULL
       `,
      [this.context.organizationId(), accountId],
    );
    const account = requireRow(rows[0], 'Bank account');
    if (String(account.status).toUpperCase() !== 'ACTIVE') {
      throw new ConflictException('Le compte bancaire sélectionné doit être actif.');
    }
    if (String(account.currency).toUpperCase() !== String(currency).toUpperCase()) {
      throw new ConflictException('La devise du compte bancaire doit correspondre à celle du transfert.');
    }
    return account;
  }

  private async assertBankTransactionTypeSupported(client: PoolClient, transactionType: string) {
    const { rows } = await client.query(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'public'
           AND t.relname = 'bank_transactions'
           AND c.contype = 'c'
           AND pg_get_constraintdef(c.oid) ILIKE '%' || $1 || '%'
       ) AS supported`,
      [transactionType],
    );
    if (!rows[0]?.supported) {
      throw new ServiceUnavailableException(
        'La migration 20260723_bank_treasury_transfers.sql doit être appliquée pour activer les transferts internes.',
      );
    }
  }

  private async createTreasuryBankTransactionInTransaction(
    client: PoolClient,
    payload: {
      transferId: number;
      transferNumber: string;
      transferDate: string;
      direction: 'IN' | 'OUT';
      bankAccount: Record<string, unknown>;
      amount: number;
      currency: string;
      reference?: string | null;
      description: string;
      counterpartyName: string;
      idempotencyKey: string;
    },
  ) {
    const transactionType = payload.direction === 'IN' ? 'TRANSFER_IN' : 'TRANSFER_OUT';
    await this.assertBankTransactionTypeSupported(client, transactionType);
    const transactionNumber = await this.nextBankTransactionNumber(client);
    const { rows } = await client.query(
      `INSERT INTO bank_transactions
        (organization_id, bank_account_id, transaction_number, transaction_date, direction, transaction_type, amount, currency,
         reference, description, counterparty_name, source_module, source_entity_type, source_entity_id, status, reversal_of_id,
         idempotency_key, created_by)
       VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, 'TREASURY_TRANSFERS', 'TREASURY_TRANSFER', $12, 'VALIDATED', NULL,
         $13, $14)
       RETURNING *`,
      [
        this.context.organizationId(),
        Number(payload.bankAccount.id),
        transactionNumber,
        payload.transferDate,
        payload.direction,
        transactionType,
        payload.amount,
        payload.currency,
        payload.reference ?? payload.transferNumber,
        payload.description,
        payload.counterpartyName,
        payload.transferId,
        payload.idempotencyKey,
        this.context.userId() ?? null,
      ],
    );
    return requireRow(rows[0], 'Bank transaction');
  }

  private async createTreasuryTransferInTransaction(
    client: PoolClient,
    sourceRegister: 'MAIN_CASH' | 'BANK',
    payload: {
      transferType: 'CASH_TO_BANK' | 'BANK_TO_CASH' | 'BANK_TO_BANK';
      cashDestination: 'MAIN_CASH' | 'GUARANTEE_CASH';
      transferDate: string;
      currency: string;
      amount: number;
      paymentMethod: string;
      sourceBankAccountId: number | null;
      destinationBankAccountId: number | null;
      reference: string | null;
      description: string | null;
      notes: string | null;
      idempotencyKey: string;
    },
  ) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`treasury-transfer:${this.context.organizationId()}:${payload.idempotencyKey}`]);
    const existing = await client.query(
      `SELECT id
       FROM treasury_transfers
       WHERE organization_id = $1
         AND idempotency_key = $2
       LIMIT 1`,
      [this.context.organizationId(), payload.idempotencyKey],
    );
    if (existing.rows[0]?.id) {
      return this.treasuryTransfer(Number(existing.rows[0].id));
    }

    const toGuaranteeCash = payload.transferType === 'BANK_TO_CASH' && payload.cashDestination === 'GUARANTEE_CASH';
    let guaranteeExchangeRate: number | null = null;
    let guaranteeExchangeRateDate: string | Date | null = null;
    if (toGuaranteeCash) {
      if (!(await this.supportsGuaranteeCashTreasuryTransfer())) {
        throw new ServiceUnavailableException(
          'La migration 20261127_treasury_transfer_guarantee_cash.sql doit être appliquée pour retirer vers la caisse des garanties.',
        );
      }
      if (payload.currency === 'CDF') {
        const rate = await this.exchangeRate();
        if (!rate || !(rate.rate > 0)) {
          throw new BadRequestException('Taux de change requis pour un retrait en CDF vers la caisse des garanties.');
        }
        guaranteeExchangeRate = rate.rate;
        guaranteeExchangeRateDate = rate.effectiveDate ?? null;
      }
    }

    const transferNumber = await this.nextTreasuryTransferNumber(client);
    const description = payload.description
      || (
        payload.transferType === 'CASH_TO_BANK'
          ? 'Dépôt de caisse en banque'
          : payload.transferType === 'BANK_TO_CASH'
            ? 'Retrait bancaire vers caisse'
            : 'Virement entre comptes bancaires'
      );

    let sourceType: 'MAIN_CASH' | 'BANK' = payload.transferType === 'CASH_TO_BANK' ? 'MAIN_CASH' : 'BANK';
    let destinationType: 'MAIN_CASH' | 'GUARANTEE_CASH' | 'BANK' = payload.transferType === 'BANK_TO_CASH' ? payload.cashDestination : 'BANK';
    let sourceCashSession: Record<string, unknown> | null = null;
    let destinationCashSession: Record<string, unknown> | null = null;
    let sourceBankAccount: Record<string, unknown> | null = null;
    let destinationBankAccount: Record<string, unknown> | null = null;

    if (payload.transferType === 'CASH_TO_BANK') {
      sourceCashSession = await this.openCashSessionForTreasury(client);
      const sourceCashSessionRow = sourceCashSession as Record<string, unknown>;
      const cashBalance = await this.treasuryCashBalanceForCurrency(
        client,
        Number(sourceCashSessionRow.id),
        payload.currency,
        Number(sourceCashSessionRow.opening_balance ?? 0),
      );
      if (payload.amount > cashBalance + 0.0001) {
        throw new ConflictException('Le solde de caisse est insuffisant pour ce dépôt en banque.');
      }
      destinationBankAccount = await this.validateBankAccountForTreasuryTransfer(client, payload.destinationBankAccountId, payload.currency, { role: 'destination' });
    } else if (payload.transferType === 'BANK_TO_CASH') {
      sourceBankAccount = await this.validateBankAccountForTreasuryTransfer(client, payload.sourceBankAccountId, payload.currency, { role: 'source', forUpdate: true });
      const sourceBankAccountRow = sourceBankAccount as Record<string, unknown>;
      if (payload.amount > Number(sourceBankAccountRow.current_balance ?? 0) + 0.0001) {
        throw new ConflictException('Le solde bancaire est insuffisant pour ce retrait vers la caisse.');
      }
      if (!toGuaranteeCash) {
        destinationCashSession = await this.openCashSessionForTreasury(client);
      }
    } else {
      sourceBankAccount = await this.validateBankAccountForTreasuryTransfer(client, payload.sourceBankAccountId, payload.currency, { role: 'source', forUpdate: true });
      destinationBankAccount = await this.validateBankAccountForTreasuryTransfer(client, payload.destinationBankAccountId, payload.currency, { role: 'destination', forUpdate: true });
      const sourceBankAccountRow = sourceBankAccount as Record<string, unknown>;
      const destinationBankAccountRow = destinationBankAccount as Record<string, unknown>;
      if (Number(sourceBankAccountRow.id) === Number(destinationBankAccountRow.id)) {
        throw new BadRequestException('Le compte source et le compte destination doivent être différents.');
      }
      if (payload.amount > Number(sourceBankAccountRow.current_balance ?? 0) + 0.0001) {
        throw new ConflictException('Le solde bancaire du compte source est insuffisant pour ce virement.');
      }
    }

    const inserted = await client.query(
      `INSERT INTO treasury_transfers
        (organization_id, transfer_number, transfer_type, transfer_date, currency, amount,
         source_type, source_cash_session_id, source_bank_account_id,
         destination_type, destination_cash_session_id, destination_bank_account_id,
         payment_method, reference, description, notes, status, idempotency_key,
         created_by, created_at, updated_at, validated_at)
       VALUES
        ($1, $2, $3, $4, $5, $6,
         $7, $8, $9,
         $10, $11, $12,
         $13, $14, $15, $16, 'VALIDATED', $17,
         $18, NOW(), NOW(), NOW())
       RETURNING *`,
      [
        this.context.organizationId(),
        transferNumber,
        payload.transferType,
        payload.transferDate,
        payload.currency,
        payload.amount,
        sourceType,
        sourceCashSession ? Number(sourceCashSession.id) : null,
        sourceBankAccount ? Number(sourceBankAccount.id) : null,
        destinationType,
        destinationCashSession ? Number(destinationCashSession.id) : null,
        destinationBankAccount ? Number(destinationBankAccount.id) : null,
        payload.paymentMethod,
        payload.reference,
        description,
        payload.notes,
        payload.idempotencyKey,
        this.context.userId() ?? null,
      ],
    );
    const transfer = requireRow(inserted.rows[0], 'Treasury transfer');

    let sourceCashMovementId: number | null = null;
    let sourceBankTransactionId: number | null = null;
    let destinationCashMovementId: number | null = null;
    let destinationBankTransactionId: number | null = null;
    let destinationGuaranteeCashMovementId: number | null = null;

    if (payload.transferType === 'CASH_TO_BANK') {
      const sourceLabel = this.treasurySupportLabel({ supportType: 'MAIN_CASH' });
      const destinationLabel = this.treasurySupportLabel({
        supportType: 'BANK',
        bankName: destinationBankAccount?.bank_name,
        accountName: destinationBankAccount?.account_name,
      });
      const cashMovement = await this.createCashMovementInTransaction(client, {
        type: 'OUT',
        category: 'BANK_DEPOSIT',
        label: 'Dépôt en banque',
        amount: payload.amount,
        movement_date: payload.transferDate,
        description,
        reference: payload.reference ?? transfer.transfer_number,
        currency: payload.currency,
        supplier: destinationLabel,
        treasury_transfer_id: transfer.id,
      });
      sourceCashMovementId = Number(cashMovement.id);
      const bankTransaction = await this.createTreasuryBankTransactionInTransaction(client, {
        transferId: Number(transfer.id),
        transferNumber: String(transfer.transfer_number),
        transferDate: payload.transferDate,
        direction: 'IN',
        bankAccount: destinationBankAccount as Record<string, unknown>,
        amount: payload.amount,
        currency: payload.currency,
        reference: payload.reference,
        description: 'Dépôt de caisse en banque',
        counterpartyName: sourceLabel,
        idempotencyKey: `${payload.idempotencyKey}:bank-in`,
      });
      destinationBankTransactionId = Number(bankTransaction.id);
    } else if (payload.transferType === 'BANK_TO_CASH') {
      const sourceLabel = this.treasurySupportLabel({
        supportType: 'BANK',
        bankName: sourceBankAccount?.bank_name,
        accountName: sourceBankAccount?.account_name,
      });
      const destinationLabel = this.treasurySupportLabel({ supportType: destinationType });
      const bankTransaction = await this.createTreasuryBankTransactionInTransaction(client, {
        transferId: Number(transfer.id),
        transferNumber: String(transfer.transfer_number),
        transferDate: payload.transferDate,
        direction: 'OUT',
        bankAccount: sourceBankAccount as Record<string, unknown>,
        amount: payload.amount,
        currency: payload.currency,
        reference: payload.reference,
        description: 'Retrait bancaire vers caisse',
        counterpartyName: destinationLabel,
        idempotencyKey: `${payload.idempotencyKey}:bank-out`,
      });
      sourceBankTransactionId = Number(bankTransaction.id);
      if (toGuaranteeCash) {
        const guaranteeMovement = await this.createGuaranteeCashMovementInTransaction(client, {
          movement_type: 'GARANTY_TRANSFER',
          type: 'IN',
          amount: payload.amount,
          currency: payload.currency,
          exchange_rate_used: guaranteeExchangeRate,
          exchange_rate_date: guaranteeExchangeRateDate,
          movement_date: payload.transferDate,
          reference: payload.reference ?? transfer.transfer_number,
          reason: description,
          notes: payload.notes,
        });
        destinationGuaranteeCashMovementId = Number(guaranteeMovement.id);
        await client.query(
          `UPDATE treasury_transfers
           SET destination_guarantee_cash_movement_id = $2
           WHERE id = $1
             AND organization_id = $3`,
          [transfer.id, destinationGuaranteeCashMovementId, this.context.organizationId()],
        );
      } else {
        const cashMovement = await this.createCashMovementInTransaction(client, {
          type: 'IN',
          category: 'BANK_WITHDRAWAL',
          label: 'Retrait bancaire reçu',
          amount: payload.amount,
          movement_date: payload.transferDate,
          description,
          reference: payload.reference ?? transfer.transfer_number,
          currency: payload.currency,
          supplier: sourceLabel,
          treasury_transfer_id: transfer.id,
        });
        destinationCashMovementId = Number(cashMovement.id);
      }
    } else {
      const sourceLabel = this.treasurySupportLabel({
        supportType: 'BANK',
        bankName: sourceBankAccount?.bank_name,
        accountName: sourceBankAccount?.account_name,
      });
      const destinationLabel = this.treasurySupportLabel({
        supportType: 'BANK',
        bankName: destinationBankAccount?.bank_name,
        accountName: destinationBankAccount?.account_name,
      });
      const sourceTransaction = await this.createTreasuryBankTransactionInTransaction(client, {
        transferId: Number(transfer.id),
        transferNumber: String(transfer.transfer_number),
        transferDate: payload.transferDate,
        direction: 'OUT',
        bankAccount: sourceBankAccount as Record<string, unknown>,
        amount: payload.amount,
        currency: payload.currency,
        reference: payload.reference,
        description: 'Virement entre comptes bancaires',
        counterpartyName: destinationLabel,
        idempotencyKey: `${payload.idempotencyKey}:source`,
      });
      sourceBankTransactionId = Number(sourceTransaction.id);
      const destinationTransaction = await this.createTreasuryBankTransactionInTransaction(client, {
        transferId: Number(transfer.id),
        transferNumber: String(transfer.transfer_number),
        transferDate: payload.transferDate,
        direction: 'IN',
        bankAccount: destinationBankAccount as Record<string, unknown>,
        amount: payload.amount,
        currency: payload.currency,
        reference: payload.reference,
        description: 'Virement entre comptes bancaires',
        counterpartyName: sourceLabel,
        idempotencyKey: `${payload.idempotencyKey}:destination`,
      });
      destinationBankTransactionId = Number(destinationTransaction.id);
    }

    await client.query(
      `UPDATE treasury_transfers
       SET source_cash_movement_id = $2,
           source_bank_transaction_id = $3,
           destination_cash_movement_id = $4,
           destination_bank_transaction_id = $5,
           updated_at = NOW()
       WHERE id = $1
         AND organization_id = $6`,
      [
        transfer.id,
        sourceCashMovementId,
        sourceBankTransactionId,
        destinationCashMovementId,
        destinationBankTransactionId,
        this.context.organizationId(),
      ],
    );

    await client.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, 'TREASURY_TRANSFER_VALIDATED', 'treasury_transfers', $3, 'POST', $4, 201, $5::JSONB)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        String(transfer.id),
        sourceRegister === 'MAIN_CASH' ? '/api/cash/treasury-transfers' : '/api/bank/treasury-transfers',
        JSON.stringify({
          transfer_id: transfer.id,
          transfer_number: transfer.transfer_number,
          transfer_type: transfer.transfer_type,
          transfer_date: transfer.transfer_date,
          amount: payload.amount,
          currency: payload.currency,
          source_type: sourceType,
          destination_type: destinationType,
          source_cash_movement_id: sourceCashMovementId,
          source_bank_transaction_id: sourceBankTransactionId,
          destination_cash_movement_id: destinationCashMovementId,
          destination_bank_transaction_id: destinationBankTransactionId,
          destination_guarantee_cash_movement_id: destinationGuaranteeCashMovementId,
        }),
      ],
    );

    return this.treasuryTransferByExecutor(client, Number(transfer.id));
  }

  private treasurySupportLabel(payload: { supportType: string; bankName?: unknown; accountName?: unknown }) {
    if (String(payload.supportType).toUpperCase() === 'MAIN_CASH') {
      return 'Caisse principale';
    }
    if (String(payload.supportType).toUpperCase() === 'GUARANTEE_CASH') {
      return 'Caisse garanties locatives';
    }
    const bankName = String(payload.bankName ?? '').trim();
    const accountName = String(payload.accountName ?? '').trim();
    return [bankName, accountName].filter(Boolean).join(' - ') || 'Compte bancaire';
  }

  private async validateBankAccountForShareholderPayout(client: PoolClient, bankAccountId: number | undefined, currency: string) {
    const accountId = Number(bankAccountId ?? 0);
    if (!accountId) {
      throw new BadRequestException('Un compte bancaire est requis pour un remboursement actionnaire par banque.');
    }
    const { rows } = await client.query(
      `SELECT ba.*,
              COALESCE(tx.current_balance, 0)::NUMERIC(14,2) AS current_balance
       FROM bank_accounts ba
       LEFT JOIN (
         SELECT bt.bank_account_id,
                SUM(CASE WHEN bt.status = 'VALIDATED' AND bt.direction = 'IN' THEN bt.amount ELSE -bt.amount END) AS current_balance
         FROM bank_transactions bt
         WHERE bt.organization_id = $1
         GROUP BY bt.bank_account_id
       ) tx ON tx.bank_account_id = ba.id
       WHERE ba.id = $2
         AND ba.organization_id = $1
         AND ba.deleted_at IS NULL
       FOR UPDATE`,
      [this.context.organizationId(), accountId],
    );
    const account = rows[0];
    if (!account) {
      throw new NotFoundException('Compte bancaire introuvable dans cette organisation.');
    }
    if (String(account.status).toUpperCase() !== 'ACTIVE') {
      throw new ConflictException('Le compte bancaire selectionne doit etre actif.');
    }
    if (String(account.currency).toUpperCase() !== String(currency).toUpperCase()) {
      throw new ConflictException('La devise du compte bancaire doit correspondre a celle du lot actionnaire.');
    }
    return account;
  }

  private normalizeShareholderPayload(body: Record<string, unknown>) {
    const shareholderType = String(body.shareholder_type ?? 'INDIVIDUAL').toUpperCase();
    if (!['INDIVIDUAL', 'COMPANY'].includes(shareholderType)) {
      throw new BadRequestException('Type d actionnaire invalide.');
    }
    const status = String(body.status ?? 'ACTIVE').toUpperCase();
    if (!['ACTIVE', 'INACTIVE', 'ARCHIVED'].includes(status)) {
      throw new BadRequestException('Statut d actionnaire invalide.');
    }
    const firstName = String(body.first_name ?? '').trim() || null;
    const lastName = String(body.last_name ?? '').trim() || null;
    const companyName = String(body.company_name ?? '').trim() || null;
    const displayName = String(
      body.display_name
      ?? (shareholderType === 'COMPANY'
        ? companyName
        : [firstName, lastName].filter(Boolean).join(' ')),
    ).trim();
    if (!displayName) {
      throw new BadRequestException('Le nom affiché de l actionnaire est obligatoire.');
    }
    const ownershipPercentage = body.ownership_percentage === '' || body.ownership_percentage === undefined || body.ownership_percentage === null
      ? null
      : Number(body.ownership_percentage);
    if (ownershipPercentage !== null && (!Number.isFinite(ownershipPercentage) || ownershipPercentage < 0 || ownershipPercentage > 100)) {
      throw new BadRequestException('Le pourcentage de détention doit être compris entre 0 et 100.');
    }
    return {
      shareholder_type: shareholderType,
      display_name: displayName,
      first_name: firstName,
      last_name: lastName,
      company_name: companyName,
      phone: String(body.phone ?? '').trim() || null,
      email: String(body.email ?? '').trim() || null,
      identity_number: String(body.identity_number ?? '').trim() || null,
      address: String(body.address ?? '').trim() || null,
      ownership_percentage: ownershipPercentage,
      notes: String(body.notes ?? '').trim() || null,
      status,
    };
  }

  private async shareholderMainCashBalances() {
    const session = await this.db.query(
      `SELECT id, opening_balance
       FROM cash_sessions
       WHERE organization_id = $1
         AND status = 'OPEN'
         AND deleted_at IS NULL
       ORDER BY opened_at DESC
       LIMIT 1`,
      [this.context.organizationId()],
    );
    const openSession = session.rows[0];
    const balances: Record<string, number> = { USD: 0, CDF: 0 };
    if (!openSession) return balances;
    const totals = await this.db.query(
      `SELECT COALESCE(currency, 'USD') AS currency,
              COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END), 0)::NUMERIC(14,2) AS balance
       FROM cash_movements
       WHERE organization_id = $1
         AND cash_session_id = $2
         AND deleted_at IS NULL
         AND category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')
       GROUP BY COALESCE(currency, 'USD')`,
      [this.context.organizationId(), openSession.id],
    );
    balances.USD = Number(openSession.opening_balance ?? 0);
    for (const row of totals.rows) {
      const currency = String(row.currency ?? 'USD').toUpperCase();
      balances[currency] = Number((balances[currency] ?? 0) + Number(row.balance ?? 0));
    }
    return balances;
  }

  private async shareholderGuaranteeCashBalances() {
    await this.ensureGuaranteeCashSchema();
    const totals = await this.db.query(
      `SELECT currency,
              COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END), 0)::NUMERIC(14,2) AS balance
       FROM guarantee_cash_movements
       WHERE organization_id = $1
         AND deleted_at IS NULL
       GROUP BY currency`,
      [this.context.organizationId()],
    );
    const balances: Record<string, number> = { USD: 0, CDF: 0 };
    for (const row of totals.rows) {
      balances[String(row.currency ?? 'USD').toUpperCase()] = Number(row.balance ?? 0);
    }
    return balances;
  }

  private async nextShareholderPayoutBatchReference(client: PoolClient) {
    const year = new Date().getFullYear();
    const { rows } = await client.query(
      `SELECT COALESCE(MAX((SUBSTRING(reference FROM $1))::INT), 0) + 1 AS value
       FROM shareholder_payout_batches
       WHERE organization_id = $2
         AND reference LIKE $3`,
      [`SPB-${year}-([0-9]+)`, this.context.organizationId(), `SPB-${year}-%`],
    );
    return `SPB-${year}-${String(rows[0]?.value ?? 1).padStart(4, '0')}`;
  }

  private async nextShareholderPayoutReceiptNumber(client: PoolClient) {
    const year = new Date().getFullYear();
    const { rows } = await client.query(
      `SELECT COALESCE(MAX((SUBSTRING(receipt_number FROM $1))::INT), 0) + 1 AS value
       FROM shareholder_payout_lines
       WHERE organization_id = $2
         AND receipt_number LIKE $3`,
      [`SHR-${year}-([0-9]+)`, this.context.organizationId(), `SHR-${year}-%`],
    );
    return `SHR-${year}-${String(rows[0]?.value ?? 1).padStart(4, '0')}`;
  }

  private async nextShareholderPayoutLineId(client: PoolClient) {
    const { rows } = await client.query(
      `SELECT nextval(pg_get_serial_sequence('shareholder_payout_lines', 'id')) AS value`,
    );
    return Number(rows[0]?.value ?? 0);
  }

  private async createShareholderPayoutInTransaction(
    client: PoolClient,
    sourceRegister: 'MAIN_CASH' | 'GUARANTEE_CASH' | 'BANK',
    body: Record<string, unknown>,
  ) {
    const payoutDate = String(body.payout_date ?? new Date().toISOString().slice(0, 10));
    const currency = String(body.currency ?? 'USD').toUpperCase();
    if (!['USD', 'CDF'].includes(currency)) {
      throw new BadRequestException('Devise de lot invalide.');
    }
    const operationType = String(body.operation_type ?? '').toUpperCase();
    if (!['SHAREHOLDER_REPAYMENT', 'SHAREHOLDER_CURRENT_ACCOUNT', 'DISTRIBUTION', 'ADVANCE', 'OTHER'].includes(operationType)) {
      throw new BadRequestException('Type d opération invalide.');
    }
    const reason = String(body.reason ?? '').trim();
    if (!reason) {
      throw new BadRequestException('Le motif est obligatoire.');
    }
    const defaultPaymentMethod = sourceRegister === 'BANK'
      ? 'BANK'
      : String(body.default_payment_method ?? body.payment_method ?? 'CASH').toUpperCase();
    if (!['CASH', 'BANK', 'MOBILE_MONEY'].includes(defaultPaymentMethod)) {
      throw new BadRequestException('Mode de paiement par défaut invalide.');
    }
    const linesInput = Array.isArray(body.lines) ? body.lines : [];
    if (!linesInput.length) {
      throw new BadRequestException('Au moins une ligne actionnaire est obligatoire.');
    }

    const normalizedLines = linesInput.map((entry, index) => {
      const row = typeof entry === 'object' && entry ? entry as Record<string, unknown> : {};
      const shareholderId = Number(row.shareholder_id ?? 0);
      const amount = Number(row.amount ?? 0);
      const paymentMethod = sourceRegister === 'BANK'
        ? 'BANK'
        : String(row.payment_method ?? defaultPaymentMethod).toUpperCase();
      if (!Number.isFinite(shareholderId) || shareholderId <= 0) {
        throw new BadRequestException(`Actionnaire invalide à la ligne ${index + 1}.`);
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException(`Montant invalide à la ligne ${index + 1}.`);
      }
      if (!['CASH', 'BANK', 'MOBILE_MONEY'].includes(paymentMethod)) {
        throw new BadRequestException(`Mode de paiement invalide à la ligne ${index + 1}.`);
      }
      return {
        shareholder_id: shareholderId,
        amount: Number(amount.toFixed(2)),
        payment_method: paymentMethod,
        reference: String(row.reference ?? '').trim() || null,
        notes: String(row.notes ?? '').trim() || null,
      };
    });

    const duplicate = normalizedLines.find((line, index) => normalizedLines.findIndex((other) => other.shareholder_id === line.shareholder_id) !== index);
    if (duplicate) {
      throw new ConflictException('Le même actionnaire ne peut pas apparaître deux fois dans le même lot.');
    }

    const totalAmount = Number(normalizedLines.reduce((sum, line) => sum + line.amount, 0).toFixed(2));
    const idempotencyKey = String(
      body.idempotency_key
      ?? [
        'SHAREHOLDER_PAYOUT',
        sourceRegister,
        this.context.organizationId(),
        payoutDate,
        currency,
        operationType,
        totalAmount.toFixed(2),
        normalizedLines.map((line) => `${line.shareholder_id}:${line.amount.toFixed(2)}`).join('|'),
      ].join(':'),
    );

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`shareholder-payout:${this.context.organizationId()}:${sourceRegister}:${idempotencyKey}`]);
    const existingBatch = await client.query(
      `SELECT id
       FROM shareholder_payout_batches
       WHERE organization_id = $1
         AND idempotency_key = $2
       LIMIT 1`,
      [this.context.organizationId(), idempotencyKey],
    );
    if (existingBatch.rows[0]) {
      return this.shareholderPayoutBatch(Number(existingBatch.rows[0].id));
    }

    const shareholderIds = normalizedLines.map((line) => line.shareholder_id);
    const shareholderRows = await client.query(
      `SELECT id, display_name, shareholder_type, status
       FROM shareholders
       WHERE organization_id = $1
         AND deleted_at IS NULL
         AND id = ANY($2::INT[])`,
      [this.context.organizationId(), shareholderIds],
    );
    if (shareholderRows.rows.length !== shareholderIds.length) {
      throw new BadRequestException('Un ou plusieurs actionnaires sont introuvables dans cette organisation.');
    }
    const shareholderMap = new Map(shareholderRows.rows.map((row) => [Number(row.id), row]));
    for (const line of normalizedLines) {
      const shareholder = shareholderMap.get(line.shareholder_id);
      if (!shareholder) {
        throw new BadRequestException('Actionnaire introuvable.');
      }
      if (String(shareholder.status) !== 'ACTIVE') {
        throw new ConflictException(`L actionnaire ${shareholder.display_name} n est pas actif.`);
      }
    }

    let availableBalance = 0;
    if (sourceRegister === 'BANK') {
      await this.ensureBankSchema();
    }
    const bankAccount = sourceRegister === 'BANK'
      ? await this.validateBankAccountForShareholderPayout(client, Number(body.bank_account_id ?? 0), currency)
      : null;
    let exchangeRateUsed: number | null = null;
    let exchangeRateDate: string | null = null;
    if (currency === 'CDF') {
      const exchangeRate = await this.exchangeRate();
      exchangeRateUsed = Number(body.exchange_rate_used ?? exchangeRate?.rate ?? 0) || null;
      exchangeRateDate = String(body.exchange_rate_date ?? exchangeRate?.effectiveDate ?? '') || null;
      if (!exchangeRateUsed || exchangeRateUsed <= 0) {
        throw new BadRequestException('Taux de change requis pour une opération en CDF.');
      }
    }
    if (sourceRegister === 'MAIN_CASH') {
      const session = await this.openSession(client);
      const totals = await client.query(
        `SELECT COALESCE(currency, 'USD') AS currency,
                COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END), 0)::NUMERIC(14,2) AS balance
         FROM cash_movements
         WHERE organization_id = $1
           AND cash_session_id = $2
           AND deleted_at IS NULL
           AND category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')
         GROUP BY COALESCE(currency, 'USD')`,
        [this.context.organizationId(), session.id],
      );
      availableBalance = currency === 'USD' ? Number(session.opening_balance ?? 0) : 0;
      for (const row of totals.rows) {
        if (String(row.currency ?? 'USD').toUpperCase() === currency) {
          availableBalance += Number(row.balance ?? 0);
        }
      }
    } else if (sourceRegister === 'GUARANTEE_CASH') {
      await this.ensureGuaranteeCashSchema();
      const totals = await client.query(
        `SELECT currency,
                COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END), 0)::NUMERIC(14,2) AS balance
         FROM guarantee_cash_movements
         WHERE organization_id = $1
           AND deleted_at IS NULL
         GROUP BY currency`,
        [this.context.organizationId()],
      );
      for (const row of totals.rows) {
        if (String(row.currency ?? 'USD').toUpperCase() === currency) {
          availableBalance = Number(row.balance ?? 0);
        }
      }
    } else {
      availableBalance = Number(bankAccount?.current_balance ?? 0);
    }

    if (totalAmount > Number(availableBalance.toFixed(2)) + 0.0001) {
      throw new ConflictException('Le total du lot dépasse le solde disponible dans la devise choisie.');
    }

    const batchReference = String(body.reference ?? '').trim() || await this.nextShareholderPayoutBatchReference(client);
    const batchInsert = await client.query(
      `INSERT INTO shareholder_payout_batches
        (organization_id, source_register, currency, payout_date, operation_type, reason, reference, notes, bank_account_id,
         total_amount, beneficiary_count, status, idempotency_key, created_by, created_at, validated_at)
       VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9,
         $10, $11, 'VALIDATED', $12, $13, NOW(), NOW())
       RETURNING *`,
      [
        this.context.organizationId(),
        sourceRegister,
        currency,
        payoutDate,
        operationType,
        reason,
        batchReference,
        String(body.notes ?? '').trim() || null,
        bankAccount ? Number(bankAccount.id) : null,
        totalAmount,
        normalizedLines.length,
        idempotencyKey,
        this.context.userId() ?? null,
      ],
    );
    const batch = requireRow(batchInsert.rows[0], 'Shareholder payout batch');

    const createdLines: Array<Record<string, unknown>> = [];
    for (const line of normalizedLines) {
      const shareholder = shareholderMap.get(line.shareholder_id)!;
      const receiptNumber = await this.nextShareholderPayoutReceiptNumber(client);
      let cashMovementId: number | null = null;
      let guaranteeCashMovementId: number | null = null;
      let bankTransactionId: number | null = null;
      if (sourceRegister === 'MAIN_CASH') {
        const movement = await this.createCashMovementInTransaction(client, {
          type: 'OUT',
          category: 'SHAREHOLDER_PAYOUT',
          label: `Remboursement actionnaire - ${shareholder.display_name}`,
          amount: line.amount,
          movement_date: payoutDate,
          description: reason,
          reference: line.reference ?? batchReference,
          currency,
          exchange_rate_used: exchangeRateUsed,
          exchange_rate_date: exchangeRateDate,
          equivalent_usd: currency === 'CDF' && exchangeRateUsed ? Number((line.amount / exchangeRateUsed).toFixed(2)) : line.amount,
          supplier: shareholder.display_name,
        });
        cashMovementId = Number(movement.id);
      } else if (sourceRegister === 'GUARANTEE_CASH') {
        const movement = await this.createGuaranteeCashMovementInTransaction(client, {
          movement_type: 'SHAREHOLDER_PAYOUT',
          type: 'OUT',
          amount: line.amount,
          currency,
          equivalent_usd: currency === 'CDF' && exchangeRateUsed ? Number((line.amount / exchangeRateUsed).toFixed(2)) : line.amount,
          movement_date: payoutDate,
          reference: line.reference ?? batchReference,
          reason,
          notes: line.notes,
          exchange_rate_used: exchangeRateUsed,
          exchange_rate_date: exchangeRateDate,
        });
        guaranteeCashMovementId = Number(movement.id);
      } else {
        const lineId = await this.nextShareholderPayoutLineId(client);
        const transactionType = await this.bankGuaranteeTransactionType(client, 'SHAREHOLDER_PAYOUT');
        const bankTransaction = await this.createGuaranteeBankTransactionInTransaction(client, {
          bankAccount: bankAccount as { id: number; bank_name?: string | null; account_name?: string | null; currency: string },
          amount: line.amount,
          currency,
          receiptNumber,
          reference: line.reference ?? batchReference,
          createdBy: this.context.userId() ?? null,
          transactionType,
          sourceModule: 'SHAREHOLDER_PAYOUTS',
          direction: 'OUT',
          sourceEntityType: 'SHAREHOLDER_PAYOUT_LINE',
          sourceEntityId: lineId,
          description: 'Remboursement actionnaire',
          tenantName: shareholder.display_name,
          leaseNumber: null,
          unitNumber: null,
        });
        bankTransactionId = Number((bankTransaction as Record<string, unknown>).id ?? 0);
        const insertedLine = await client.query(
          `INSERT INTO shareholder_payout_lines
            (id, organization_id, batch_id, shareholder_id, amount, currency, payment_method, reference, notes,
             cash_movement_id, guarantee_cash_movement_id, bank_transaction_id, receipt_number)
           VALUES
            ($1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, $12, $13)
           RETURNING *`,
          [
            lineId,
            this.context.organizationId(),
            batch.id,
            line.shareholder_id,
            line.amount,
            currency,
            'BANK',
            line.reference,
            line.notes,
            null,
            null,
            bankTransactionId,
            receiptNumber,
          ],
        );
        createdLines.push({
          ...insertedLine.rows[0],
          shareholder_name: shareholder.display_name,
          shareholder_type: shareholder.shareholder_type,
          bank_transaction_id: bankTransactionId,
        });
        continue;
      }

      const insertedLine = await client.query(
        `INSERT INTO shareholder_payout_lines
          (organization_id, batch_id, shareholder_id, amount, currency, payment_method, reference, notes,
           cash_movement_id, guarantee_cash_movement_id, bank_transaction_id, receipt_number)
         VALUES
          ($1, $2, $3, $4, $5, $6, $7, $8,
           $9, $10, $11, $12)
         RETURNING *`,
        [
          this.context.organizationId(),
          batch.id,
          line.shareholder_id,
          line.amount,
          currency,
          line.payment_method,
          line.reference,
          line.notes,
          cashMovementId,
          guaranteeCashMovementId,
          null,
          receiptNumber,
        ],
      );
      createdLines.push({
        ...insertedLine.rows[0],
        shareholder_name: shareholder.display_name,
        shareholder_type: shareholder.shareholder_type,
      });
    }

    await client.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, 'SHAREHOLDER_PAYOUT_VALIDATED', 'shareholder_payout_batches', $3, 'POST', $4, 201, $5::JSONB)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        String(batch.id),
        sourceRegister === 'MAIN_CASH' ? '/api/cash/shareholder-payouts' : '/api/guarantee-cash/shareholder-payouts',
        JSON.stringify({
          batch_id: batch.id,
          source_register: sourceRegister,
          currency,
          total_amount: totalAmount,
          beneficiary_count: normalizedLines.length,
          operation_type: operationType,
          reason,
          lines: createdLines.map((line) => ({
            shareholder_id: line.shareholder_id,
            shareholder_name: line.shareholder_name,
            amount: line.amount,
            currency: line.currency,
            receipt_number: line.receipt_number,
            cash_movement_id: line.cash_movement_id,
            guarantee_cash_movement_id: line.guarantee_cash_movement_id,
          })),
        }),
      ],
    );

    return {
      ...batch,
      lines: createdLines,
    };
  }

  private computeTenantCreditBalanceState(originalAmount: number, allocationsTotal: number, refundsTotal: number) {
    const remainingAmount = Number(Math.max(originalAmount - allocationsTotal - refundsTotal, 0).toFixed(2));
    const hasAllocations = allocationsTotal > 0;
    const hasRefunds = refundsTotal > 0;
    const nextStatus = hasAllocations
      ? (remainingAmount <= 0 ? 'USED' : 'PARTIALLY_USED')
      : hasRefunds
        ? (remainingAmount <= 0 ? 'REFUNDED' : 'PARTIALLY_USED')
        : 'AVAILABLE';
    return { remainingAmount, nextStatus };
  }

  private async linkedTenantCreditCashMovementInTransaction(client: PoolClient, creditId: number, paymentId: number | null) {
    const { rows } = await client.query(
      `SELECT cm.*,
              (SELECT cs.status FROM cash_sessions cs WHERE cs.id = cm.cash_session_id) AS session_status
       FROM cash_movements cm
       WHERE cm.organization_id = $1
         AND cm.deleted_at IS NULL
         AND (cm.tenant_credit_id = $2 OR ($3::INT IS NOT NULL AND cm.payment_id = $3::INT))
       ORDER BY CASE WHEN cm.tenant_credit_id = $2 THEN 0 ELSE 1 END, cm.id DESC
       LIMIT 1
       FOR UPDATE`,
      [this.context.organizationId(), creditId, paymentId],
    );
    return rows[0] ?? null;
  }

  private async updateTenantCreditInTransaction(client: PoolClient, id: number, body: Record<string, unknown>) {
    const reason = String(body.reason ?? body.correction_reason ?? '').trim();
    if (!reason) {
      throw new BadRequestException('Le motif de correction est obligatoire.');
    }

    const creditResult = await client.query(
      `SELECT *
       FROM tenant_credits
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [id, this.context.organizationId()],
    );
    const credit = requireRow(creditResult.rows[0], 'Tenant credit') as Record<string, any>;

    if (body.currency !== undefined && String(body.currency ?? '').trim().toUpperCase() !== String(credit.currency ?? 'USD').toUpperCase()) {
      throw new BadRequestException('La devise du crédit locataire ne peut pas être modifiée.');
    }
    if (body.tenant_id !== undefined && Number(body.tenant_id ?? 0) !== Number(credit.tenant_id ?? 0)) {
      throw new BadRequestException('Le locataire du crédit locataire ne peut pas être modifié.');
    }
    if (body.organization_id !== undefined && Number(body.organization_id ?? 0) !== this.context.organizationId()) {
      throw new BadRequestException('L organisation du crédit locataire ne peut pas être modifiée.');
    }

    const paymentId = Number(credit.source_payment_id ?? 0) || null;
    const paymentResult = await client.query(
      `SELECT *
       FROM payments
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [paymentId, this.context.organizationId()],
    );
    const payment = requireRow(paymentResult.rows[0], 'Tenant credit payment') as Record<string, any>;

    const allocationStats = await client.query(
      `SELECT COUNT(*)::INT AS count,
              COALESCE(SUM(amount_applied), 0)::NUMERIC(14,2) AS total
       FROM tenant_credit_allocations
       WHERE tenant_credit_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const refundStats = await client.query(
      `SELECT COUNT(*)::INT AS count,
              COALESCE(SUM(amount), 0)::NUMERIC(14,2) AS total
       FROM tenant_credit_refunds
       WHERE tenant_credit_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );

    const allocationCount = Number(allocationStats.rows[0]?.count ?? 0);
    const allocationsTotal = Number(allocationStats.rows[0]?.total ?? 0);
    const refundCount = Number(refundStats.rows[0]?.count ?? 0);
    const refundsTotal = Number(refundStats.rows[0]?.total ?? 0);
    const consumedTotal = Number((allocationsTotal + refundsTotal).toFixed(2));

    const currency = String(credit.currency ?? payment.currency ?? 'USD').toUpperCase();
    const originalAmount = Number(credit.original_amount ?? 0);
    const currentPaymentDate = String(credit.payment_date ?? payment.payment_date ?? '').slice(0, 10);
    const currentReference = String(credit.reference ?? payment.reference ?? '').trim();
    const currentNotes = String(credit.notes ?? payment.notes ?? '').trim();
    const currentPaymentMethod = String(payment.payment_method ?? 'CASH').toUpperCase();

    const requestedAmount = body.original_amount === undefined && body.amount === undefined
      ? originalAmount
      : Number(body.original_amount ?? body.amount ?? 0);
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new BadRequestException('Le montant du crédit doit être strictement positif.');
    }
    const normalizedAmount = Number(requestedAmount.toFixed(2));
    if (normalizedAmount < consumedTotal) {
      throw new BadRequestException('Le montant ne peut pas être inférieur au total déjà utilisé ou remboursé.');
    }

    const nextPaymentDate = body.payment_date === undefined
      ? currentPaymentDate
      : String(body.payment_date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextPaymentDate)) {
      throw new BadRequestException('La date du crédit locataire est invalide.');
    }

    const nextReference = body.reference === undefined
      ? (currentReference || null)
      : (String(body.reference ?? '').trim() || null);
    const nextNotes = body.notes === undefined
      ? (currentNotes || null)
      : (String(body.notes ?? '').trim() || null);

    const nextPaymentMethod = body.payment_method === undefined
      ? currentPaymentMethod
      : String(body.payment_method ?? '').trim().toUpperCase();
    if (!['CASH', 'BANK', 'MOBILE_MONEY'].includes(nextPaymentMethod)) {
      throw new BadRequestException('Mode de paiement invalide.');
    }
    if (nextPaymentMethod !== currentPaymentMethod && [nextPaymentMethod, currentPaymentMethod].includes('BANK')) {
      throw new ConflictException('La modification du mode de paiement bancaire n est pas supportée pour ce crédit.');
    }

    const amountChanged = normalizedAmount !== Number(originalAmount.toFixed(2));
    const paymentDateChanged = nextPaymentDate !== currentPaymentDate;
    const referenceChanged = (nextReference ?? '') !== currentReference;

    const linkedMovement = await this.linkedTenantCreditCashMovementInTransaction(client, id, paymentId);
    if (amountChanged && !linkedMovement) {
      throw new ConflictException('La correction monétaire directe n est pas disponible pour ce crédit. Utilisez une écriture de correction ou un remboursement.');
    }
    if (amountChanged && linkedMovement && String(linkedMovement.session_status ?? '') !== 'OPEN') {
      throw new ConflictException('La caisse liée est clôturée. Utilisez une écriture de correction.');
    }
    if (paymentDateChanged && linkedMovement && String(linkedMovement.session_status ?? '') !== 'OPEN') {
      throw new ConflictException('La caisse liée est clôturée. Utilisez une écriture de correction.');
    }

    const exchangeRateUsed = currency === 'CDF'
      ? Number(payment.exchange_rate_used ?? linkedMovement?.exchange_rate_used ?? 0)
      : null;
    if (currency === 'CDF' && amountChanged && !(Number(exchangeRateUsed) > 0)) {
      throw new ConflictException('Impossible de corriger ce crédit CDF sans taux de change source valide.');
    }
    const exchangeRateDate = currency === 'CDF'
      ? String(payment.exchange_rate_date ?? linkedMovement?.exchange_rate_date ?? currentPaymentDate)
      : null;
    const totalEquivalentUsd = currency === 'CDF'
      ? Number((normalizedAmount / Number(exchangeRateUsed || 1)).toFixed(2))
      : normalizedAmount;
    const nextAmountUsd = currency === 'USD' ? normalizedAmount : 0;
    const nextAmountCdf = currency === 'CDF' ? normalizedAmount : 0;

    const beforeSnapshot = {
      original_amount: Number(credit.original_amount ?? 0),
      remaining_amount: Number(credit.remaining_amount ?? 0),
      payment_date: currentPaymentDate,
      reference: credit.reference ?? payment.reference ?? null,
      notes: credit.notes ?? payment.notes ?? null,
      payment_method: currentPaymentMethod,
      allocation_count: allocationCount,
      allocations_total: allocationsTotal,
      refund_count: refundCount,
      refunds_total: refundsTotal,
      currency,
      cash_movement_id: Number(linkedMovement?.id ?? 0) || null,
      cash_session_status: linkedMovement?.session_status ?? null,
    };

    const { remainingAmount, nextStatus } = this.computeTenantCreditBalanceState(normalizedAmount, allocationsTotal, refundsTotal);

    await client.query(
      `UPDATE payments
       SET payment_date = $2,
           payment_method = $3,
           reference = $4,
           notes = $5,
           amount = $6,
           amount_usd = $7,
           amount_cdf = $8,
           cdf_equivalent_usd = $9,
           total_equivalent_usd = $10
       WHERE id = $1
         AND organization_id = $11
         AND deleted_at IS NULL`,
      [
        paymentId,
        nextPaymentDate,
        nextPaymentMethod,
        nextReference,
        nextNotes,
        totalEquivalentUsd,
        nextAmountUsd,
        nextAmountCdf,
        currency === 'CDF' ? totalEquivalentUsd : 0,
        totalEquivalentUsd,
        this.context.organizationId(),
      ],
    );

    await client.query(
      `UPDATE tenant_credits
       SET original_amount = $2,
           remaining_amount = $3,
           status = $4,
           payment_date = $5,
           reference = $6,
           notes = $7,
           updated_at = NOW()
       WHERE id = $1
         AND organization_id = $8
         AND deleted_at IS NULL`,
      [
        id,
        normalizedAmount,
        remainingAmount,
        nextStatus,
        nextPaymentDate,
        nextReference,
        nextNotes,
        this.context.organizationId(),
      ],
    );

    if (linkedMovement && (amountChanged || paymentDateChanged || referenceChanged)) {
      await client.query(
        `UPDATE cash_movements
         SET amount = $2,
             movement_date = $3,
             reference = $4,
             exchange_rate_used = $5,
             exchange_rate_date = $6,
             equivalent_usd = $7
         WHERE id = $1
           AND organization_id = $8
           AND deleted_at IS NULL`,
        [
          Number(linkedMovement.id),
          normalizedAmount,
          nextPaymentDate,
          nextReference,
          currency === 'CDF' ? Number(exchangeRateUsed) : null,
          currency === 'CDF' ? exchangeRateDate : null,
          totalEquivalentUsd,
          this.context.organizationId(),
        ],
      );
      await client.query(
        `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
         VALUES ($1, $2, 'TENANT_CREDIT_SOURCE_MOVEMENT_UPDATED', 'cash', $3, 'PATCH', $4, 200, $5::JSONB)`,
        [
          this.context.organizationId(),
          this.context.userId() ?? null,
          String(linkedMovement.id),
          `/api/cash/movements/${Number(linkedMovement.id)}`,
          JSON.stringify({
            tenant_credit_id: id,
            reason,
            before: {
              amount: Number(linkedMovement.amount ?? 0),
              movement_date: String(linkedMovement.movement_date ?? '').slice(0, 10),
              reference: linkedMovement.reference ?? null,
              equivalent_usd: Number(linkedMovement.equivalent_usd ?? 0),
            },
            after: {
              amount: normalizedAmount,
              movement_date: nextPaymentDate,
              reference: nextReference,
              equivalent_usd: totalEquivalentUsd,
            },
          }),
        ],
      );
    }

    await client.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, 'TENANT_CREDIT_UPDATED', 'tenant_credits', $3, 'PATCH', $4, 200, $5::JSONB)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        String(id),
        `/api/tenant-credits/${id}`,
        JSON.stringify({
          reason,
          before: beforeSnapshot,
          after: {
            original_amount: normalizedAmount,
            remaining_amount: remainingAmount,
            payment_date: nextPaymentDate,
            reference: nextReference,
            notes: nextNotes,
            payment_method: nextPaymentMethod,
            status: nextStatus,
            currency,
            allocations_total: allocationsTotal,
            refunds_total: refundsTotal,
            cash_movement_id: Number(linkedMovement?.id ?? 0) || null,
            cash_session_status: linkedMovement?.session_status ?? null,
          },
        }),
      ],
    );

    return id;
  }

  private async nextTenantCreditRefundReceiptNumber(client: PoolClient) {
    const year = new Date().getFullYear();
    const { rows } = await client.query(
      `SELECT COALESCE(MAX((SUBSTRING(receipt_number FROM $1))::INT), 0) + 1 AS value
       FROM tenant_credit_refunds
       WHERE receipt_number LIKE $2
         AND organization_id = $3`,
      [`TCRF-${year}-([0-9]+)`, `TCRF-${year}-%`, this.context.organizationId()],
    );
    return `TCRF-${year}-${String(rows[0].value).padStart(4, '0')}`;
  }

  private async refundTenantCreditInTransaction(
    client: PoolClient,
    id: number,
    body: Record<string, unknown>,
    cancelWholeCredit: boolean,
  ) {
    const creditResult = await client.query(
      `SELECT *
       FROM tenant_credits
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL
       FOR UPDATE`,
      [id, this.context.organizationId()],
    );
    const credit = requireRow(creditResult.rows[0], 'Tenant credit');
    const remainingBefore = Number(credit.remaining_amount ?? 0);
    if (!(remainingBefore > 0)) {
      throw new ConflictException('Aucun solde disponible à rembourser pour ce crédit locataire.');
    }

    const allocationStats = await client.query(
      `SELECT COUNT(*)::INT AS count,
              COALESCE(SUM(amount_applied), 0)::NUMERIC(14,2) AS total
       FROM tenant_credit_allocations
       WHERE tenant_credit_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const refundStats = await client.query(
      `SELECT COUNT(*)::INT AS count,
              COALESCE(SUM(amount), 0)::NUMERIC(14,2) AS total
       FROM tenant_credit_refunds
       WHERE tenant_credit_id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const allocationCount = Number(allocationStats.rows[0]?.count ?? 0);
    const refundCount = Number(refundStats.rows[0]?.count ?? 0);
    const sourcePayment = await client.query(
      `SELECT exchange_rate_used, exchange_rate_date, cdf_equivalent_usd, total_equivalent_usd
       FROM payments
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NULL`,
      [credit.source_payment_id, this.context.organizationId()],
    );
    const paymentRow = sourcePayment.rows[0];
    if (String(credit.currency ?? 'USD') === 'CDF' && !(Number(paymentRow?.exchange_rate_used ?? 0) > 0)) {
      throw new ConflictException('Impossible de rembourser ce crédit CDF sans taux de change source valide.');
    }

    const refundDate = String(body.refund_date ?? new Date().toISOString().slice(0, 10));
    const paymentMethod = String(body.payment_method ?? 'CASH').toUpperCase();
    const reference = String(body.reference ?? `TCR-${id}-${refundDate}`).trim();
    const reason = String(body.reason ?? '').trim();
    if (!reason) throw new BadRequestException('Le motif est obligatoire.');
    if (!['CASH', 'BANK', 'MOBILE_MONEY'].includes(paymentMethod)) {
      throw new BadRequestException('Mode de remboursement invalide.');
    }

    if (cancelWholeCredit) {
      if (allocationCount > 0) {
        throw new ConflictException('Ce crédit a déjà été utilisé. Seul le solde disponible peut être remboursé.');
      }
      if (refundCount > 0) {
        throw new ConflictException('Ce crédit a déjà fait l objet d un remboursement. L annulation globale n est plus autorisée.');
      }
      if (Number(credit.original_amount ?? 0) !== remainingBefore) {
        throw new ConflictException('Seul un crédit totalement inutilisé peut être annulé.');
      }
    }

    const requestedAmount = cancelWholeCredit ? remainingBefore : Number(body.amount ?? 0);
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new BadRequestException('Montant de remboursement invalide.');
    }
    const amount = Number(requestedAmount.toFixed(2));
    if (amount > remainingBefore) {
      throw new ConflictException('Le montant demandé dépasse le solde disponible du crédit.');
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tenant-credit-refund:${this.context.organizationId()}:${id}`]);

    const idempotencyKey = String(
      body.idempotency_key
      ?? [
        cancelWholeCredit ? 'TENANT_CREDIT_CANCEL' : 'TENANT_CREDIT_REFUND',
        this.context.organizationId(),
        id,
        refundDate,
        amount.toFixed(2),
        paymentMethod,
        reference,
      ].join(':'),
    );
    const existingRefund = await client.query(
      `SELECT id
       FROM tenant_credit_refunds
       WHERE organization_id = $1
         AND idempotency_key = $2
         AND deleted_at IS NULL
       LIMIT 1`,
      [this.context.organizationId(), idempotencyKey],
    );
    if (existingRefund.rows[0]) {
      throw new ConflictException('Cette opération de remboursement a déjà été enregistrée.');
    }

    const receiptNumber = await this.nextTenantCreditRefundReceiptNumber(client);
    const refundInsert = await client.query(
      `INSERT INTO tenant_credit_refunds
        (organization_id, tenant_credit_id, tenant_id, lease_id, amount, currency, refund_date, payment_method,
         reference, reason, cash_movement_id, receipt_number, status, created_by, idempotency_key)
       VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, NULL, $11, $12, $13, $14)
       RETURNING *`,
      [
        this.context.organizationId(),
        id,
        credit.tenant_id,
        credit.lease_id ?? null,
        amount,
        String(credit.currency ?? 'USD'),
        refundDate,
        paymentMethod,
        reference || null,
        reason,
        receiptNumber,
        cancelWholeCredit ? 'CANCELLED' : 'REFUNDED',
        this.context.userId() ?? null,
        idempotencyKey,
      ],
    );
    const refund = requireRow(refundInsert.rows[0], 'Tenant credit refund');

    const movement = await this.createCashMovementInTransaction(client, {
      type: 'OUT',
      category: 'TENANT_CREDIT_REFUND',
      label: cancelWholeCredit ? 'Annulation de crédit locataire' : 'Remboursement de crédit locataire',
      amount,
      movement_date: refundDate,
      tenant_id: credit.tenant_id,
      description: cancelWholeCredit ? 'Annulation de crédit locataire' : 'Remboursement de crédit locataire',
      reference: reference || receiptNumber,
      currency: String(credit.currency ?? 'USD'),
      exchange_rate_used: paymentRow?.exchange_rate_used ?? null,
      exchange_rate_date: paymentRow?.exchange_rate_date ?? null,
      equivalent_usd:
        String(credit.currency ?? 'USD') === 'CDF'
          ? Number((amount / Number(paymentRow?.exchange_rate_used ?? 1)).toFixed(2))
          : amount,
      tenant_credit_id: credit.id,
    });
    if (await this.columnExists('cash_movements', 'tenant_credit_id')) {
      await client.query(
        `UPDATE cash_movements
         SET tenant_credit_id = $1
         WHERE id = $2 AND organization_id = $3`,
        [credit.id, movement.id, this.context.organizationId()],
      );
    }
    await client.query(
      `UPDATE tenant_credit_refunds
       SET cash_movement_id = $2
       WHERE id = $1 AND organization_id = $3`,
      [refund.id, movement.id, this.context.organizationId()],
    );

    const remainingAfter = Number((remainingBefore - amount).toFixed(2));
    const nextStatus = cancelWholeCredit
      ? 'CANCELLED'
      : remainingAfter <= 0
        ? 'REFUNDED'
        : 'PARTIALLY_USED';
    await client.query(
      `UPDATE tenant_credits
       SET remaining_amount = $2,
           status = $3,
           updated_at = NOW()
       WHERE id = $1
         AND organization_id = $4`,
      [credit.id, remainingAfter, nextStatus, this.context.organizationId()],
    );
    await client.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, $3, 'tenant_credits', $4, 'POST', $5, 200, $6)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        cancelWholeCredit ? 'TENANT_CREDIT_CANCELLED' : 'TENANT_CREDIT_REFUNDED',
        String(credit.id),
        cancelWholeCredit ? `/api/tenant-credits/${credit.id}/cancel` : `/api/tenant-credits/${credit.id}/refund`,
        JSON.stringify({
          tenant_credit_id: credit.id,
          tenant_id: credit.tenant_id,
          lease_id: credit.lease_id,
          previous_remaining_amount: remainingBefore,
          refunded_amount: amount,
          new_remaining_amount: remainingAfter,
          currency: credit.currency,
          reason,
          refund_id: refund.id,
          receipt_number: receiptNumber,
          cash_movement_id: movement.id,
        }),
      ],
    );

    return {
      credit: await this.tenantCreditDetailInTransaction(client, credit.id),
      refund: { ...refund, cash_movement_id: movement.id, receipt_number: receiptNumber },
      cash_movement: movement,
    };
  }

  private async tenantCreditDetailInTransaction(client: PoolClient, id: number) {
    const { rows } = await client.query(
      `SELECT tc.*
       FROM tenant_credits tc
       WHERE tc.id = $1
         AND tc.organization_id = $2
         AND tc.deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Tenant credit');
  }

  async refreshInvoiceStatusInTransaction(client: PoolClient, organizationId: number, invoiceId: number) {
    await client.query(
      `UPDATE invoices i
       SET status = CASE
         WHEN i.status = 'DRAFT' THEN 'DRAFT'
         WHEN i.status = 'CANCELLED' THEN 'CANCELLED'
         WHEN s.paid_amount <= 0 THEN 'UNPAID'
         WHEN s.paid_amount < i.total THEN 'PARTIAL'
         ELSE 'PAID'
       END
       FROM invoice_payment_summary s
       WHERE s.invoice_id = i.id
         AND i.id = $1
         AND i.organization_id = $2`,
      [invoiceId, organizationId],
    );
  }

  async unitOccupationHistory(unitId: number) {
    const { rows } = await this.db.query(
      `SELECT l.*, CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, g.amount AS guarantee_amount, g.status AS guarantee_status
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id
       LEFT JOIN lease_guarantees g ON g.lease_id = l.id AND g.deleted_at IS NULL
       WHERE l.unit_id = $1 AND l.organization_id = $2 AND l.deleted_at IS NULL AND l.archived_at IS NULL
       ORDER BY l.start_date DESC, l.id DESC`,
      [unitId, this.context.organizationId()],
    );
    return rows;
  }

  async tenantLeases(tenantId: number) {
    const { rows } = await this.db.query(
      `SELECT l.*, u.number AS unit_number, b.name AS building_name, g.amount AS guarantee_amount, g.status AS guarantee_status
       FROM leases l
       JOIN units u ON u.id = l.unit_id
       JOIN buildings b ON b.id = u.building_id
       LEFT JOIN lease_guarantees g ON g.lease_id = l.id AND g.deleted_at IS NULL
       WHERE l.tenant_id = $1 AND l.organization_id = $2 AND l.deleted_at IS NULL AND l.archived_at IS NULL
       ORDER BY l.start_date DESC, l.id DESC`,
      [tenantId, this.context.organizationId()],
    );
    return rows;
  }

  async activeLeasesByBuilding(buildingId?: number) {
    const { rows } = await this.db.query(
      `SELECT l.*, CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, u.number AS unit_number, b.name AS building_name
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id
       JOIN units u ON u.id = l.unit_id
       JOIN buildings b ON b.id = u.building_id
       WHERE l.organization_id = $1 AND l.deleted_at IS NULL AND l.archived_at IS NULL AND l.status = 'ACTIVE'
         AND ($2::INT IS NULL OR b.id = $2)
       ORDER BY b.name, u.number`,
      [this.context.organizationId(), buildingId ?? null],
    );
    return rows;
  }

  async rentalUnitsAvailability() {
    const { rows } = await this.db.query(
      `SELECT b.name AS building_name, u.id AS unit_id, u.number, u.status,
              CASE WHEN l.id IS NULL THEN 'Libre' ELSE 'Occupée' END AS occupancy
       FROM units u
       JOIN buildings b ON b.id = u.building_id
       LEFT JOIN leases l ON l.unit_id = u.id AND l.status = 'ACTIVE' AND l.deleted_at IS NULL AND l.archived_at IS NULL
       WHERE u.organization_id = $1 AND u.deleted_at IS NULL
       ORDER BY b.name, u.number`,
      [this.context.organizationId()],
    );
    return rows;
  }

  async createLeaseInvoice(id: number) {
    const invoice = await this.db.transaction(async (client) => {
      const lease = await client.query(
        `SELECT l.*, u.building_id FROM leases l JOIN units u ON u.id = l.unit_id WHERE l.id = $1 AND l.organization_id = $2 AND l.deleted_at IS NULL AND l.archived_at IS NULL`,
        [id, this.context.organizationId()],
      );
      const row = requireRow(lease.rows[0], 'Lease');
      const sequence = await client.query(`SELECT COALESCE(MAX((SUBSTRING(invoice_number FROM $1))::INT), 0) + 1 AS value FROM invoices WHERE invoice_number LIKE $2`, [
        `INV-${new Date().getFullYear()}-([0-9]+)`,
        `INV-${new Date().getFullYear()}-%`,
      ]);
      const nextId = await client.query(`SELECT nextval('invoices_id_seq')::INT AS value`);
      const number = `INV-${new Date().getFullYear()}-${String(sequence.rows[0].value).padStart(4, '0')}`;
      const today = new Date();
      const due = new Date(today.getFullYear(), today.getMonth(), 10);
      const rentAmount = Number(row.monthly_rent ?? 0) + Number(row.maintenance_fee_amount ?? 0);
      const syndicAmount = Number(row.monthly_syndic_amount ?? 0);
      const totalAmount = rentAmount + syndicAmount;
      const invoice = await client.query(
        `INSERT INTO invoices (id, tenant_id, lease_id, unit_id, building_id, invoice_number, month, year, issue_date, due_date, status, total, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE, $9, 'UNPAID', $10, $11) RETURNING *`,
        [nextId.rows[0].value, row.tenant_id, row.id, row.unit_id, row.building_id, number, today.getMonth() + 1, today.getFullYear(), due.toISOString().slice(0, 10), totalAmount, this.context.organizationId()],
      );
      if (rentAmount > 0) {
        await client.query(
          'INSERT INTO invoice_items (invoice_id, item_type, description, amount, organization_id) VALUES ($1, $2, $3, $4, $5)',
          [invoice.rows[0].id, 'Monthly rent', this.invoicePeriodDescription('Loyer', today.getMonth() + 1, today.getFullYear()), rentAmount, this.context.organizationId()],
        );
      }
      if (syndicAmount > 0) {
        await client.query(
          'INSERT INTO invoice_items (invoice_id, item_type, description, amount, organization_id) VALUES ($1, $2, $3, $4, $5)',
          [invoice.rows[0].id, 'Syndic', this.invoicePeriodDescription('Syndic', today.getMonth() + 1, today.getFullYear()), syndicAmount, this.context.organizationId()],
        );
      }
      return invoice.rows[0];
    });
    void this.sendLeaseInvoiceEmailIfEnabled(invoice).catch((error) => {
      this.logger.error(
        `[INVOICE] async receipt email failed invoiceId=${Number(invoice.id)} organizationId=${this.context.organizationId()} message=${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return invoice;
  }

  private async appendInvoiceItemSummaries(rows: Record<string, any>[]): Promise<Record<string, any>[]> {
    const invoiceIds = rows.map((row) => Number(row.id)).filter(Number.isFinite);
    if (!invoiceIds.length) return rows;
    const summaries = await this.db.query(
      `SELECT invoice_id,
              COALESCE(SUM(CASE WHEN item_type = 'Monthly rent' OR description = 'Monthly rent' OR description ILIKE 'Loyer %' THEN amount ELSE 0 END), 0)::FLOAT AS rent_amount,
              COALESCE(SUM(CASE WHEN item_type = 'Syndic' OR description = 'Syndic' OR description ILIKE 'Syndic %' THEN amount ELSE 0 END), 0)::FLOAT AS syndic_amount,
              COALESCE(JSONB_AGG(JSONB_BUILD_OBJECT(
                'id', id,
                'item_type', item_type,
                'description', description,
                'amount', amount
              ) ORDER BY id), '[]'::JSONB) AS items
       FROM invoice_items
       WHERE organization_id = $1
         AND deleted_at IS NULL
         AND invoice_id = ANY($2::INT[])
       GROUP BY invoice_id`,
      [this.context.organizationId(), invoiceIds],
    );
    const summaryMap = new Map<number, Record<string, any>>(summaries.rows.map((row) => [Number(row.invoice_id), row as Record<string, any>]));
    return rows.map((row) => {
      const summary = summaryMap.get(Number(row.id));
      return {
        ...row,
        rent_amount: Number(summary?.rent_amount ?? 0),
        syndic_amount: Number(summary?.syndic_amount ?? 0),
        items: Array.isArray(summary?.items) ? summary.items : [],
      };
    });
  }

  private invoicePeriodDescription(prefix: string, month: number, year: number) {
    const monthLabel = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'][month - 1] ?? String(month);
    return `${prefix} ${monthLabel} ${year}`;
  }

  async reportsDashboard() {
    const organizationId = this.context.organizationId();
    const [occupation, revenue, payments, overdue, guarantees, cash] = await Promise.all([
      this.db.query(
        `SELECT status AS name, COUNT(*)::INT AS value
         FROM units
         WHERE organization_id = $1 AND deleted_at IS NULL
         GROUP BY status
         ORDER BY status`,
        [organizationId],
      ),
      this.db.query(
        `SELECT b.name, COALESCE(SUM(i.total), 0)::FLOAT AS value
         FROM buildings b
         LEFT JOIN invoices i ON i.building_id = b.id AND i.deleted_at IS NULL
         WHERE b.organization_id = $1 AND b.deleted_at IS NULL
         GROUP BY b.id, b.name
         ORDER BY b.name`,
        [organizationId],
      ),
      this.db.query(
        `SELECT TO_CHAR(payment_date, 'YYYY-MM') AS name, COALESCE(SUM(amount), 0)::FLOAT AS value
         FROM payments
         WHERE organization_id = $1 AND deleted_at IS NULL
         GROUP BY TO_CHAR(payment_date, 'YYYY-MM')
         ORDER BY name`,
        [organizationId],
      ),
      this.db.query(
        `SELECT COUNT(*)::INT AS count, COALESCE(SUM(COALESCE(s.remaining_amount, i.total)), 0)::FLOAT AS amount
         FROM invoices i
         LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
         WHERE i.organization_id = $1 AND i.deleted_at IS NULL AND i.status <> 'PAID' AND i.due_date < CURRENT_DATE`,
        [organizationId],
      ),
      this.db.query(
        `SELECT status AS name, COUNT(*)::INT AS value, COALESCE(SUM(amount), 0)::FLOAT AS amount
         FROM lease_guarantees
         WHERE organization_id = $1 AND deleted_at IS NULL
         GROUP BY status
         ORDER BY status`,
        [organizationId],
      ),
      this.db.query(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'IN' THEN amount ELSE 0 END), 0)::FLOAT AS total_in,
           COALESCE(SUM(CASE WHEN type = 'OUT' THEN amount ELSE 0 END), 0)::FLOAT AS total_out
         FROM cash_movements
         WHERE organization_id = $1
           AND deleted_at IS NULL
           AND category NOT IN ('LEASE_GUARANTEE', 'LEASE_GUARANTEE_REFUND')`,
        [organizationId],
      ),
    ]);
    return {
      occupation: occupation.rows,
      revenue_by_building: revenue.rows,
      monthly_payments: payments.rows,
      overdue: overdue.rows[0],
      guarantees: guarantees.rows,
      cash_summary: {
        ...cash.rows[0],
        balance: Number(cash.rows[0]?.total_in ?? 0) - Number(cash.rows[0]?.total_out ?? 0),
      },
    };
  }

  private reportPeriod(filters: { month?: string; year?: string; start?: string; end?: string }) {
    if (filters.month && filters.year) {
      const month = Number(filters.month);
      const year = Number(filters.year);
      if (month >= 1 && month <= 12 && year > 1900) {
        const paddedMonth = String(month).padStart(2, '0');
        const lastDay = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
        return { start: `${year}-${paddedMonth}-01`, end: lastDay };
      }
    }
    return { start: filters.start ?? '2000-01-01', end: filters.end ?? '2999-12-31' };
  }

  private invoiceStatusClause(alias: string, parameterIndex: number) {
    return `($${parameterIndex}::TEXT IS NULL
      OR ($${parameterIndex} = 'OVERDUE' AND ${alias}.status <> 'PAID' AND ${alias}.due_date < CURRENT_DATE)
      OR ($${parameterIndex} <> 'OVERDUE' AND ${alias}.status = $${parameterIndex}))`;
  }

  async buildingReport(
    id: number,
    filters: { month?: string; year?: string; start?: string; end?: string; paymentStatus?: string; tenantId?: number; unitId?: number } = {},
  ) {
    const organizationId = this.context.organizationId();
    const period = this.reportPeriod(filters);
    const params: unknown[] = [
      id,
      period.start,
      period.end,
      organizationId,
      filters.tenantId ?? null,
      filters.unitId ?? null,
      filters.paymentStatus || null,
    ];
    const building = await this.db.query('SELECT * FROM buildings WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL', [id, organizationId]);
    const units = await this.db.query(
      `SELECT * FROM units
       WHERE building_id = $1 AND organization_id = $2 AND deleted_at IS NULL
         AND ($3::INT IS NULL OR id = $3)
       ORDER BY number`,
      [id, organizationId, filters.unitId ?? null],
    );
    const tenants = await this.db.query(
      `SELECT DISTINCT ON (t.id)
              t.id, CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, t.phone, t.email,
              u.number AS unit_number, l.id AS lease_id, l.status AS lease_status,
              l.monthly_rent, l.maintenance_fee_amount, l.monthly_syndic_amount
       FROM tenants t
       JOIN leases l ON l.tenant_id = t.id AND l.deleted_at IS NULL
       JOIN units u ON u.id = l.unit_id
       WHERE u.building_id = $1 AND t.organization_id = $2 AND t.deleted_at IS NULL
         AND ($3::INT IS NULL OR t.id = $3)
         AND ($4::INT IS NULL OR u.id = $4)
       ORDER BY t.id, l.status = 'ACTIVE' DESC, l.start_date DESC`,
      [id, organizationId, filters.tenantId ?? null, filters.unitId ?? null],
    );
    const invoices = await this.db.query(
      `SELECT i.id, i.tenant_id, i.invoice_number, i.month, i.year, i.issue_date, i.due_date, i.status, i.total,
              i.last_reminder_at, COALESCE(i.reminder_count, 0)::INT AS reminder_count,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, t.phone, t.email,
              u.number AS unit_number,
              COALESCE(s.paid_amount, 0)::FLOAT AS paid_amount,
              COALESCE(s.remaining_amount, i.total)::FLOAT AS remaining_amount
       FROM invoices i
       JOIN tenants t ON t.id = i.tenant_id
       LEFT JOIN leases l ON l.id = i.lease_id
       LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id)
       LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
       WHERE COALESCE(i.building_id, u.building_id) = $1
         AND i.issue_date BETWEEN $2 AND $3
         AND i.organization_id = $4
         AND i.deleted_at IS NULL
         AND ($5::INT IS NULL OR i.tenant_id = $5)
         AND ($6::INT IS NULL OR COALESCE(i.unit_id, l.unit_id, t.unit_id) = $6)
         AND ${this.invoiceStatusClause('i', 7)}
       ORDER BY i.issue_date DESC, i.invoice_number`,
      params,
    );
    const invoiceRows = await this.appendInvoiceItemSummaries(invoices.rows);
    const payments = await this.db.query(
      `SELECT p.id, p.payment_date, p.amount, p.payment_method, p.reference,
              i.invoice_number, i.tenant_id,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name,
              u.number AS unit_number
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
       JOIN tenants t ON t.id = i.tenant_id
       LEFT JOIN leases l ON l.id = i.lease_id
       LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id)
       WHERE COALESCE(i.building_id, u.building_id) = $1
         AND p.payment_date BETWEEN $2 AND $3
         AND p.organization_id = $4
         AND p.deleted_at IS NULL
         AND ($5::INT IS NULL OR i.tenant_id = $5)
         AND ($6::INT IS NULL OR COALESCE(i.unit_id, l.unit_id, t.unit_id) = $6)
         AND ${this.invoiceStatusClause('i', 7)}
       ORDER BY p.payment_date DESC, p.id DESC`,
      params,
    );
    const paidTenantIds = new Set(payments.rows.map((row) => row.tenant_id).filter(Boolean));
    const tenantsPaid = Array.from(
      new Map(
        payments.rows
          .filter((row) => row.tenant_id)
          .map((row) => {
            const tenant = tenants.rows.find((item) => Number(item.id) === Number(row.tenant_id));
            return [row.tenant_id, { tenant_id: row.tenant_id, tenant_name: row.tenant_name, unit_number: row.unit_number, phone: tenant?.phone, email: tenant?.email }];
          }),
      ).values(),
    );
    const tenantsUnpaid = Array.from(
      new Map(
        invoiceRows
          .filter((row) => row.tenant_id && !paidTenantIds.has(row.tenant_id) && row.status !== 'PAID')
          .map((row) => [
            row.tenant_id,
            {
              tenant_id: row.tenant_id,
              tenant_name: row.tenant_name,
              phone: row.phone,
              email: row.email,
              unit_number: row.unit_number,
              invoice_id: row.id,
              invoice_number: row.invoice_number,
              remaining_amount: row.remaining_amount,
              last_reminder_at: row.last_reminder_at,
              reminder_count: row.reminder_count,
            },
          ]),
      ).values(),
    );
    const tenantSituations = tenants.rows.map((tenant) => {
      const tenantInvoices = invoiceRows.filter((invoice) => Number(invoice.tenant_id) === Number(tenant.id));
      const totalInvoiced = tenantInvoices.reduce((sum, invoice) => sum + Number(invoice.total), 0);
      const totalPaid = tenantInvoices.reduce((sum, invoice) => sum + Number(invoice.paid_amount), 0);
      const remaining = tenantInvoices.reduce((sum, invoice) => sum + Number(invoice.remaining_amount), 0);
      const totalRentInvoiced = tenantInvoices.reduce((sum, invoice) => sum + Number(invoice.rent_amount ?? 0), 0);
      const totalSyndicInvoiced = tenantInvoices.reduce((sum, invoice) => sum + Number(invoice.syndic_amount ?? 0), 0);
      const paidCount = tenantInvoices.filter((invoice) => invoice.status === 'PAID').length;
      const partialCount = tenantInvoices.filter((invoice) => invoice.status === 'PARTIAL').length;
      const unpaidCount = tenantInvoices.filter((invoice) => invoice.status === 'UNPAID').length;
      const overdueCount = tenantInvoices.filter((invoice) => invoice.status !== 'PAID' && new Date(invoice.due_date) < new Date()).length;
      return {
        ...tenant,
        payment_status: tenantInvoices.length === 0 ? 'NOT_INVOICED' : overdueCount > 0 && remaining > 0 ? 'OVERDUE' : remaining <= 0 ? 'PAID' : totalPaid > 0 ? 'PARTIAL' : 'UNPAID',
        total_invoiced: totalInvoiced,
        total_rent_invoiced: totalRentInvoiced,
        total_syndic_invoiced: totalSyndicInvoiced,
        total_paid: totalPaid,
        remaining_amount: remaining,
        paid_invoices: paidCount,
        partial_invoices: partialCount,
        unpaid_invoices: unpaidCount,
        overdue_invoices: overdueCount,
      };
    });
    const buildingRow = requireRow(building.rows[0], 'Building');
    const realUnitsTotal = units.rows.length;
    const fallbackUnitsTotal = Number(buildingRow.total_units ?? 0);
    const displayUnitsTotal = realUnitsTotal > 0 ? realUnitsTotal : fallbackUnitsTotal;
    const occupied = units.rows.filter((unit) => unit.status === 'OCCUPIED').length;
    const vacant = realUnitsTotal > 0 ? realUnitsTotal - occupied : fallbackUnitsTotal;
    const financeSummary = {
      invoices: invoiceRows.length,
      paid_invoices: invoiceRows.filter((row) => row.status === 'PAID').length,
      partial_invoices: invoiceRows.filter((row) => row.status === 'PARTIAL').length,
      unpaid_invoices: invoiceRows.filter((row) => row.status !== 'PAID' && row.status !== 'CANCELLED').length,
      overdue_invoices: invoiceRows.filter((row) => row.status !== 'PAID' && new Date(row.due_date) < new Date()).length,
      total_invoiced: invoiceRows.reduce((sum, row) => sum + Number(row.total ?? 0), 0),
      total_rent_invoiced: invoiceRows.reduce((sum, row) => sum + Number(row.rent_amount ?? 0), 0),
      total_syndic_invoiced: invoiceRows.reduce((sum, row) => sum + Number(row.syndic_amount ?? 0), 0),
      total_paid: invoiceRows.reduce((sum, row) => sum + Number(row.paid_amount ?? 0), 0),
      remaining: invoiceRows.reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0),
    };
    return {
      building: buildingRow,
      period,
      filters,
      units_total: displayUnitsTotal,
      occupied_units: occupied,
      vacant_units: vacant,
      occupancy_rate: displayUnitsTotal ? Math.round((occupied / displayUnitsTotal) * 100) : 0,
      tenants: tenants.rows,
      tenant_situations: tenantSituations,
      finances: financeSummary,
      units: units.rows,
      payments: payments.rows,
      tenants_paid: tenantsPaid,
      tenants_unpaid: tenantsUnpaid,
      paid_invoices: invoiceRows.filter((row) => row.status === 'PAID'),
      partial_invoices: invoiceRows.filter((row) => row.status === 'PARTIAL'),
      unpaid_invoices: invoiceRows.filter((row) => row.status === 'UNPAID'),
      overdue_invoices: invoiceRows.filter((row) => row.status !== 'PAID' && new Date(row.due_date) < new Date()),
    };
  }

  async paymentsReport(filters: { start?: string; end?: string; buildingId?: number; tenantId?: number; status?: string; paymentMethod?: string } = {}) {
    const start = filters.start ?? '2000-01-01';
    const end = filters.end ?? '2999-12-31';
    const organizationId = this.context.organizationId();
    const invoices = await this.db.query(
      `SELECT i.*, CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, b.name AS building_name, u.number AS unit_number,
              COALESCE(s.paid_amount, 0)::FLOAT AS paid_amount,
              COALESCE(s.remaining_amount, i.total)::FLOAT AS remaining_amount
       FROM invoices i
       JOIN tenants t ON t.id = i.tenant_id
       LEFT JOIN units u ON u.id = i.unit_id
       LEFT JOIN buildings b ON b.id = i.building_id
       LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
       WHERE i.issue_date BETWEEN $1 AND $2
         AND i.organization_id = $6
         AND i.deleted_at IS NULL
         AND ($3::INT IS NULL OR b.id = $3)
         AND ($4::INT IS NULL OR t.id = $4)
         AND ($5::TEXT IS NULL OR i.status = $5)
       ORDER BY i.issue_date DESC`,
      [start, end, filters.buildingId ?? null, filters.tenantId ?? null, filters.status || null, organizationId],
    );
    const payments = await this.db.query(
      `SELECT p.*, i.tenant_id, CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, i.invoice_number, i.status AS invoice_status, b.name AS building_name
       FROM payments p
       LEFT JOIN invoices i ON i.id = p.invoice_id
       LEFT JOIN tenants t ON t.id = i.tenant_id
       LEFT JOIN buildings b ON b.id = i.building_id
       WHERE p.payment_date BETWEEN $1 AND $2
         AND p.organization_id = $6
         AND p.deleted_at IS NULL
         AND ($3::INT IS NULL OR b.id = $3)
         AND ($4::INT IS NULL OR t.id = $4)
         AND ($5::TEXT IS NULL OR p.payment_method = $5)
       ORDER BY p.payment_date DESC, p.id DESC`,
      [start, end, filters.buildingId ?? null, filters.tenantId ?? null, filters.paymentMethod || null, organizationId],
    );
    const rows = invoices.rows;
    const paidTenantIds = new Set(payments.rows.map((row) => row.tenant_id).filter(Boolean));
    return {
      payments_received: payments.rows,
      invoices: rows,
      total_invoiced: rows.reduce((sum, row) => sum + Number(row.total), 0),
      total_paid: payments.rows.reduce((sum, row) => sum + Number(row.amount), 0),
      remaining: rows.reduce((sum, row) => sum + Number(row.remaining_amount), 0),
      tenants_paid: Array.from(new Map(payments.rows.filter((row) => row.tenant_id).map((row) => [row.tenant_id, { tenant_id: row.tenant_id, tenant_name: row.tenant_name }])).values()),
      tenants_unpaid: rows
        .filter((row) => row.tenant_id && !paidTenantIds.has(row.tenant_id) && row.status !== 'PAID')
        .map((row) => ({ tenant_id: row.tenant_id, tenant_name: row.tenant_name, invoice_number: row.invoice_number, remaining_amount: row.remaining_amount })),
      paid: rows.filter((row) => row.status === 'PAID'),
      partial: rows.filter((row) => row.status === 'PARTIAL'),
      unpaid: rows.filter((row) => row.status === 'UNPAID'),
      overdue: rows.filter((row) => row.status !== 'PAID' && new Date(row.due_date) < new Date()),
    };
  }

  async tenantReport(
    id: number,
    filters: { month?: string; year?: string; start?: string; end?: string; invoiceStatus?: string; buildingId?: number; unitId?: number; leaseId?: number } = {},
  ) {
    const organizationId = this.context.organizationId();
    const period = this.reportPeriod(filters);
    const tenant = await this.db.query('SELECT * FROM tenants WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL', [id, organizationId]);
    const leases = await this.db.query(
      `SELECT l.*, u.number AS unit_number, b.id AS building_id, b.name AS building_name, g.amount AS guarantee_amount, g.paid_amount AS guarantee_paid, g.status AS guarantee_status
       FROM leases l
       JOIN units u ON u.id = l.unit_id
       JOIN buildings b ON b.id = u.building_id
       LEFT JOIN lease_guarantees g ON g.lease_id = l.id AND g.deleted_at IS NULL
       WHERE l.tenant_id = $1 AND l.organization_id = $2 AND l.deleted_at IS NULL
         AND ($3::INT IS NULL OR b.id = $3)
         AND ($4::INT IS NULL OR u.id = $4)
         AND ($5::INT IS NULL OR l.id = $5)
       ORDER BY l.start_date DESC`,
      [id, organizationId, filters.buildingId ?? null, filters.unitId ?? null, filters.leaseId ?? null],
    );
    const invoices = await this.db.query(
      `SELECT i.*, b.name AS building_name, u.number AS unit_number,
              COALESCE(s.paid_amount, 0)::FLOAT AS paid_amount,
              COALESCE(s.remaining_amount, i.total)::FLOAT AS remaining_amount
       FROM invoices i
       LEFT JOIN units u ON u.id = i.unit_id
       LEFT JOIN buildings b ON b.id = i.building_id
       LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
       WHERE i.tenant_id = $1
         AND i.organization_id = $2
         AND i.issue_date BETWEEN $3 AND $4
         AND i.deleted_at IS NULL
         AND ($5::INT IS NULL OR i.building_id = $5)
         AND ($6::INT IS NULL OR i.unit_id = $6)
         AND ($7::INT IS NULL OR i.lease_id = $7)
         AND ${this.invoiceStatusClause('i', 8)}
       ORDER BY i.issue_date DESC, i.invoice_number`,
      [id, organizationId, period.start, period.end, filters.buildingId ?? null, filters.unitId ?? null, filters.leaseId ?? null, filters.invoiceStatus || null],
    );
    const invoiceRows = await this.appendInvoiceItemSummaries(invoices.rows);
    const payments = await this.db.query(
      `SELECT p.*, i.tenant_id, i.invoice_number, i.status AS invoice_status, b.name AS building_name, u.number AS unit_number
       FROM payments p
       LEFT JOIN invoices i ON i.id = p.invoice_id
       LEFT JOIN buildings b ON b.id = i.building_id
       LEFT JOIN units u ON u.id = i.unit_id
       WHERE i.tenant_id = $1
         AND p.organization_id = $2
         AND p.payment_date BETWEEN $3 AND $4
         AND p.deleted_at IS NULL
         AND ($5::INT IS NULL OR i.building_id = $5)
         AND ($6::INT IS NULL OR i.unit_id = $6)
         AND ($7::INT IS NULL OR i.lease_id = $7)
         AND ${this.invoiceStatusClause('i', 8)}
       ORDER BY p.payment_date DESC`,
      [id, organizationId, period.start, period.end, filters.buildingId ?? null, filters.unitId ?? null, filters.leaseId ?? null, filters.invoiceStatus || null],
    );
    const documents = await this.db.query(
      `SELECT *
       FROM (
         SELECT
           ld.id,
           ld.lease_id,
           ld.document_type,
           ld.file_name,
           ld.file_url,
           ld.uploaded_at AS document_date,
           l.status AS lease_status,
           u.number AS unit_number,
           b.name AS building_name,
           'LEASE_DOCUMENT'::TEXT AS source_type
         FROM lease_documents ld
         JOIN leases l ON l.id = ld.lease_id
         JOIN units u ON u.id = l.unit_id
         JOIN buildings b ON b.id = u.building_id
         WHERE l.tenant_id = $1
           AND ld.organization_id = $2
           AND ld.deleted_at IS NULL
           AND ($3::INT IS NULL OR b.id = $3)
           AND ($4::INT IS NULL OR u.id = $4)
           AND ($5::INT IS NULL OR l.id = $5)

         UNION ALL

         SELECT
           cg.id,
           cg.lease_id,
           'LEASE_CONTRACT'::TEXT AS document_type,
           COALESCE(cg.docx_file_name, cg.pdf_file_name, cg.signed_contract_file_name, 'Contrat') AS file_name,
           COALESCE(cg.docx_file_url, cg.pdf_file_url, cg.signed_contract_file_url) AS file_url,
           cg.generated_at AS document_date,
           l.status AS lease_status,
           u.number AS unit_number,
           b.name AS building_name,
           'LEASE_CONTRACT'::TEXT AS source_type
         FROM lease_contract_generations cg
         JOIN leases l ON l.id = cg.lease_id
         JOIN units u ON u.id = l.unit_id
         JOIN buildings b ON b.id = u.building_id
         WHERE l.tenant_id = $1
           AND cg.organization_id = $2
           AND cg.deleted_at IS NULL
           AND ($3::INT IS NULL OR b.id = $3)
           AND ($4::INT IS NULL OR u.id = $4)
           AND ($5::INT IS NULL OR l.id = $5)
       ) docs
       ORDER BY docs.document_date DESC NULLS LAST, docs.id DESC`,
      [id, organizationId, filters.buildingId ?? null, filters.unitId ?? null, filters.leaseId ?? null],
    );
    const rows = invoiceRows;
    const totalInvoiced = rows.reduce((sum, row) => sum + Number(row.total), 0);
    const totalRentInvoiced = rows.reduce((sum, row) => sum + Number(row.rent_amount ?? 0), 0);
    const totalSyndicInvoiced = rows.reduce((sum, row) => sum + Number(row.syndic_amount ?? 0), 0);
    const totalPaid = rows.reduce((sum, row) => sum + Number(row.paid_amount), 0);
    const remaining = rows.reduce((sum, row) => sum + Number(row.remaining_amount), 0);
    const currentLeases = leases.rows.filter((lease) => this.isActiveLease(lease));
    const activeLeaseIds = new Set(currentLeases.map((lease) => Number(lease.id)).filter((leaseId) => Number.isFinite(leaseId)));
    const activeUnitIds = new Set(currentLeases.map((lease) => Number(lease.unit_id)).filter((unitId) => Number.isFinite(unitId)));
    const totalActiveRentAmount = currentLeases.reduce(
      (sum, lease) => sum + Number(lease.monthly_rent ?? 0) + Number(lease.maintenance_fee_amount ?? 0),
      0,
    );
    const totalActiveGuaranteeAmount = currentLeases.reduce(
      (sum, lease) => sum + this.tenantLeaseGuaranteeAmount(lease),
      0,
    );
    const paidInvoices: Record<string, unknown>[] = [];
    const partialInvoices: Record<string, unknown>[] = [];
    const unpaidInvoices: Record<string, unknown>[] = [];
    const overdueInvoices: Record<string, unknown>[] = [];
    rows.forEach((row) => {
      const category = this.tenantInvoiceCategory(row);
      if (category === 'PAID') paidInvoices.push(row);
      else if (category === 'PARTIAL') partialInvoices.push(row);
      else if (category === 'OVERDUE') overdueInvoices.push(row);
      else unpaidInvoices.push(row);
    });
    return {
      tenant: requireRow(tenant.rows[0], 'Tenant'),
      period,
      filters,
      leases: leases.rows,
      total_lease_count: new Set(leases.rows.map((lease) => Number(lease.id)).filter((leaseId) => Number.isFinite(leaseId))).size,
      active_lease_count: activeLeaseIds.size,
      active_unit_count: activeUnitIds.size,
      total_active_rent_amount: totalActiveRentAmount,
      total_active_guarantee_amount: totalActiveGuaranteeAmount,
      active_leases: currentLeases,
      old_leases: leases.rows.filter((lease) => !currentLeases.includes(lease)),
      guarantees: leases.rows.map((lease) => ({
        lease_id: lease.id,
        building_name: lease.building_name,
        unit_number: lease.unit_number,
        guarantee_months: lease.guarantee_months,
        amount: this.tenantLeaseGuaranteeAmount(lease),
        paid_amount: lease.guarantee_paid ?? lease.rental_guarantee_paid ?? 0,
        remaining_amount: Math.max(
          this.tenantLeaseGuaranteeAmount(lease) - Number(lease.guarantee_paid ?? lease.rental_guarantee_paid ?? 0),
          0,
        ),
        payment_date: lease.rental_guarantee_payment_date ?? null,
        status: lease.guarantee_status ?? lease.rental_guarantee_status,
      })),
      payments: payments.rows,
      documents: documents.rows,
      payments_received: payments.rows,
      invoices: rows,
      total_invoiced: totalInvoiced,
      total_rent_invoiced: totalRentInvoiced,
      total_syndic_invoiced: totalSyndicInvoiced,
      total_paid: totalPaid,
      remaining,
      tenants_paid: totalPaid > 0 ? [{ tenant_id: id, tenant_name: `${tenant.rows[0]?.first_name ?? ''} ${tenant.rows[0]?.last_name ?? ''}`.trim() }] : [],
      tenants_unpaid: remaining > 0 ? [{ tenant_id: id, tenant_name: `${tenant.rows[0]?.first_name ?? ''} ${tenant.rows[0]?.last_name ?? ''}`.trim(), remaining_amount: remaining }] : [],
      paid: paidInvoices,
      partial: partialInvoices,
      unpaid: unpaidInvoices,
      overdue: overdueInvoices,
    };
  }

  async tenantStatement(id: number, filters: { month?: string; year?: string; start?: string; end?: string } = {}) {
    return this.accountStatement('tenant', id, filters);
  }

  async unitStatement(id: number, filters: { month?: string; year?: string; start?: string; end?: string } = {}) {
    return this.accountStatement('unit', id, filters);
  }

  async buildingStatement(id: number, filters: { month?: string; year?: string; start?: string; end?: string } = {}) {
    return this.accountStatement('building', id, filters);
  }

  private statementPeriod(filters: { month?: string; year?: string; start?: string; end?: string }) {
    return this.reportPeriod(filters);
  }

  private isActiveLease(lease: Record<string, any>) {
    const startDate = this.normalizeLeaseDate(lease.start_date);
    const endDate = this.normalizeLeaseDate(lease.end_date);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const status = String(lease.status ?? '').toUpperCase();
    return Boolean(
      startDate &&
        startDate.getTime() <= today.getTime() &&
        (!endDate || endDate.getTime() >= today.getTime()) &&
        !['DRAFT', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(status),
    );
  }

  private normalizeLeaseDate(value: unknown) {
    if (!value) return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    }
    const raw = String(value).trim();
    if (!raw) return null;
    const isoDate = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0];
    if (isoDate) {
      const [year, month, day] = isoDate.split('-').map((part) => Number(part));
      if ([year, month, day].every((part) => Number.isFinite(part))) {
        return new Date(year, month - 1, day);
      }
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  }

  private tenantLeaseGuaranteeAmount(lease: Record<string, any>) {
    const persistentAmount = lease.rental_guarantee_amount ?? lease.guarantee_amount ?? lease.amount;
    if (persistentAmount != null && persistentAmount !== '') {
      return Number(persistentAmount ?? 0);
    }
    const guaranteeMonths = Number(lease.guarantee_months ?? 0);
    const rentAmount = Number(lease.monthly_rent ?? 0) + Number(lease.maintenance_fee_amount ?? 0);
    return rentAmount * Math.max(guaranteeMonths, 0);
  }

  private tenantInvoiceCategory(row: Record<string, any>) {
    const status = String(row.status ?? '').toUpperCase();
    const paidAmount = Number(row.paid_amount ?? 0);
    const remainingAmount = Number(row.remaining_amount ?? row.total ?? 0);
    const dueDate = row.due_date ? new Date(`${String(row.due_date).slice(0, 10)}T23:59:59`) : null;
    const now = new Date();

    if (status === 'PAID' || remainingAmount <= 0) return 'PAID';
    if (paidAmount > 0 && remainingAmount > 0) return 'PARTIAL';
    if (dueDate && dueDate.getTime() < now.getTime()) return 'OVERDUE';
    return 'UNPAID';
  }

  private statementMovementOrder(type: string) {
    if (type === 'INVOICE') return 1;
    if (type === 'TENANT_CREDIT') return 2;
    if (type === 'PAYMENT') return 3;
    if (type === 'TENANT_CREDIT_ALLOCATION') return 4;
    if (type === 'TENANT_CREDIT_REFUND') return 5;
    return 0;
  }

  private statementEntityLabel(scope: 'tenant' | 'unit' | 'building', row: Record<string, any>) {
    if (scope === 'tenant') {
      return row.tenant_type === 'COMPANY'
        ? row.company_name
        : [row.first_name, row.last_name, row.post_name].filter(Boolean).join(' ').trim();
    }
    if (scope === 'unit') {
      return `${row.building_name ?? ''}${row.building_name && row.number ? ' - ' : ''}${row.number ?? ''}`.trim();
    }
    return row.name ?? row.building_name ?? `#${row.id}`;
  }

  private statementEntitySubtitle(scope: 'tenant' | 'unit' | 'building', row: Record<string, any>) {
    if (scope === 'tenant') {
      if (row.tenant_type === 'COMPANY') {
        return [row.rccm, row.legal_representative_name].filter(Boolean).join(' · ') || null;
      }
      return [row.phone, row.email].filter(Boolean).join(' · ') || null;
    }
    if (scope === 'unit') {
      return [row.building_address, row.active_lease_end_date ? `Fin bail ${row.active_lease_end_date}` : null].filter(Boolean).join(' · ') || null;
    }
    return [row.city, row.address].filter(Boolean).join(' · ') || null;
  }

  private async accountStatement(scope: 'tenant' | 'unit' | 'building', id: number, filters: { month?: string; year?: string; start?: string; end?: string } = {}) {
    const organizationId = this.context.organizationId();
    const period = this.statementPeriod(filters);
    const currency = 'USD';
    const source = await this.statementSource(scope, id, organizationId);
    const openingBalance = await this.statementOpeningBalance(scope, id, organizationId, period.start);
    const invoiceRows = await this.statementInvoices(scope, id, organizationId, period.start, period.end);
    const paymentRows = await this.statementPayments(scope, id, organizationId, period.start, period.end);
    const tenantCreditRows = await this.statementTenantCredits(scope, id, organizationId, period.start, period.end);
    const tenantCreditRefundRows = await this.statementTenantCreditRefunds(scope, id, organizationId, period.start, period.end);
    const tenantCreditAllocationRows = await this.statementTenantCreditAllocations(scope, id, organizationId, period.start, period.end);
    const guaranteeRows = await this.statementGuarantees(scope, id, organizationId);
    const movements = this.statementMovements(
      openingBalance,
      invoiceRows,
      paymentRows,
      tenantCreditRows,
      tenantCreditRefundRows,
      tenantCreditAllocationRows,
      currency,
      period.start,
    );
    const debits = invoiceRows.reduce((sum, row) => sum + Number(row.total ?? 0), 0)
      + tenantCreditRefundRows.reduce((sum, row) => sum + Number(row.statement_amount ?? row.amount ?? 0), 0);
    const credits = paymentRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0)
      + tenantCreditRows.reduce((sum, row) => sum + Number(row.statement_amount ?? row.original_amount ?? 0), 0);
    const closingBalance = Number(openingBalance ?? 0) + debits - credits;
    return {
      kind: scope.toUpperCase(),
      entity: source.entity,
      period,
      currency,
      opening_balance: Number(openingBalance ?? 0),
      totals: {
        debits,
        credits,
        closing_balance: Number(closingBalance.toFixed(2)),
        invoices_count: invoiceRows.length,
        payments_count: paymentRows.length + tenantCreditRows.length,
        refunds_count: tenantCreditRefundRows.length,
      },
      movements,
      invoices: invoiceRows,
      payments: paymentRows,
      tenant_credits: tenantCreditRows,
      tenant_credit_refunds: tenantCreditRefundRows,
      tenant_credit_allocations: tenantCreditAllocationRows,
      guarantees: guaranteeRows,
      guarantee_totals: {
        expected: guaranteeRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0),
        paid: guaranteeRows.reduce((sum, row) => sum + Number(row.paid_amount ?? 0), 0),
        remaining: guaranteeRows.reduce((sum, row) => sum + Math.max(Number(row.amount ?? 0) - Number(row.paid_amount ?? 0), 0), 0),
      },
    };
  }

  private async statementSource(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number) {
    if (scope === 'tenant') {
      const { rows } = await this.db.query(
        `SELECT t.*, u.number AS unit_number, b.name AS building_name, b.address AS building_address
         FROM tenants t
         LEFT JOIN units u ON u.id = t.unit_id
         LEFT JOIN buildings b ON b.id = u.building_id
         WHERE t.id = $1 AND t.organization_id = $2 AND t.deleted_at IS NULL`,
        [id, organizationId],
      );
      const row = requireRow(rows[0], 'Tenant');
      return {
        entity: {
          id: row.id,
          entity_type: 'TENANT',
          title: this.statementEntityLabel('tenant', row),
          subtitle: this.statementEntitySubtitle('tenant', row),
          tenant: row,
        },
      };
    }
    if (scope === 'unit') {
      const { rows } = await this.db.query(
        `SELECT u.*, b.name AS building_name, b.address AS building_address,
                t.id AS tenant_id, CONCAT(t.first_name, ' ', t.last_name) AS tenant_name,
                t.phone AS tenant_phone, t.email AS tenant_email,
                l.end_date AS active_lease_end_date
         FROM units u
         JOIN buildings b ON b.id = u.building_id
         LEFT JOIN tenants t ON t.unit_id = u.id AND t.status = 'ACTIVE' AND t.deleted_at IS NULL
         LEFT JOIN leases l ON l.unit_id = u.id AND l.status = 'ACTIVE' AND l.deleted_at IS NULL
         WHERE u.id = $1 AND u.organization_id = $2 AND u.deleted_at IS NULL`,
        [id, organizationId],
      );
      const row = requireRow(rows[0], 'Unit');
      return {
        entity: {
          id: row.id,
          entity_type: 'UNIT',
          title: this.statementEntityLabel('unit', row),
          subtitle: this.statementEntitySubtitle('unit', row),
          unit: row,
        },
      };
    }
    const { rows } = await this.db.query(
      `SELECT b.*
       FROM buildings b
       WHERE b.id = $1 AND b.organization_id = $2 AND b.deleted_at IS NULL`,
      [id, organizationId],
    );
    const row = requireRow(rows[0], 'Building');
    return {
      entity: {
        id: row.id,
        entity_type: 'BUILDING',
        title: this.statementEntityLabel('building', row),
        subtitle: this.statementEntitySubtitle('building', row),
        building: row,
      },
    };
  }

  private statementInvoiceScope(scope: 'tenant' | 'unit' | 'building') {
    if (scope === 'tenant') return 'i.tenant_id = $1';
    if (scope === 'unit') return 'COALESCE(i.unit_id, l.unit_id, t.unit_id) = $1';
    return 'COALESCE(i.building_id, u.building_id) = $1';
  }

  private statementPaymentScope(scope: 'tenant' | 'unit' | 'building') {
    if (scope === 'tenant') return 'i.tenant_id = $1';
    if (scope === 'unit') return 'COALESCE(i.unit_id, l.unit_id, t.unit_id) = $1';
    return 'COALESCE(i.building_id, u.building_id) = $1';
  }

  private async statementOpeningBalance(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number, start: string) {
    const invoiceCondition = this.statementInvoiceScope(scope);
    const paymentCondition = this.statementPaymentScope(scope);
    const invoiceSql = scope === 'tenant'
      ? `SELECT COALESCE(SUM(i.total), 0)::FLOAT AS total
         FROM invoices i
         WHERE ${invoiceCondition}
           AND i.issue_date < $3
           AND i.organization_id = $2
           AND i.deleted_at IS NULL
           AND i.status NOT IN ('DRAFT', 'CANCELLED')`
      : scope === 'unit'
        ? `SELECT COALESCE(SUM(i.total), 0)::FLOAT AS total
           FROM invoices i
           LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
           LEFT JOIN tenants t ON t.id = i.tenant_id AND t.organization_id = i.organization_id
           WHERE ${invoiceCondition}
             AND i.issue_date < $3
             AND i.organization_id = $2
             AND i.deleted_at IS NULL
             AND i.status NOT IN ('DRAFT', 'CANCELLED')`
        : `SELECT COALESCE(SUM(i.total), 0)::FLOAT AS total
           FROM invoices i
           LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
           LEFT JOIN tenants t ON t.id = i.tenant_id AND t.organization_id = i.organization_id
           LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
           WHERE ${invoiceCondition}
             AND i.issue_date < $3
             AND i.organization_id = $2
             AND i.deleted_at IS NULL
             AND i.status NOT IN ('DRAFT', 'CANCELLED')`;
    const paymentSql = `WITH scoped_payments AS (
       SELECT pa.amount::FLOAT AS amount
       FROM payment_allocations pa
       JOIN payments p ON p.id = pa.payment_id
         AND p.organization_id = pa.organization_id AND p.deleted_at IS NULL
       JOIN invoices i ON i.id = pa.invoice_id
         AND i.organization_id = pa.organization_id AND i.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
       LEFT JOIN tenants t ON t.id = i.tenant_id AND t.organization_id = i.organization_id
       LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
       WHERE ${paymentCondition}
         AND p.payment_date < $3
         AND pa.organization_id = $2
         AND pa.deleted_at IS NULL
         AND COALESCE(p.payment_type, 'INVOICE') <> 'TENANT_CREDIT_ALLOCATION'

       UNION ALL

       SELECT p.amount::FLOAT AS amount
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
         AND i.organization_id = p.organization_id AND i.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
       LEFT JOIN tenants t ON t.id = i.tenant_id AND t.organization_id = i.organization_id
       LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
       WHERE ${paymentCondition}
         AND p.payment_date < $3
         AND p.organization_id = $2
         AND p.deleted_at IS NULL
         AND COALESCE(p.payment_type, 'INVOICE') <> 'TENANT_CREDIT_ALLOCATION'
         AND NOT EXISTS (
           SELECT 1 FROM payment_allocations pa
           WHERE pa.payment_id = p.id AND pa.organization_id = p.organization_id AND pa.deleted_at IS NULL
         )
     )
     SELECT COALESCE(SUM(amount), 0)::FLOAT AS total FROM scoped_payments`;
    const creditScope = this.statementTenantCreditScope(scope);
    const tenantCreditSql = `SELECT COALESCE(SUM(
         CASE WHEN tc.currency = 'CDF' THEN COALESCE(p.total_equivalent_usd, 0) ELSE tc.original_amount END
       ), 0)::FLOAT AS total
       FROM tenant_credits tc
       JOIN payments p ON p.id = tc.source_payment_id AND p.organization_id = tc.organization_id AND p.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = tc.lease_id AND l.organization_id = tc.organization_id
       LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = tc.organization_id
       WHERE ${creditScope}
         AND tc.organization_id = $2
         AND tc.deleted_at IS NULL
         AND tc.payment_date < $3::DATE`;
    const tenantCreditRefundSql = `SELECT COALESCE(SUM(
         CASE WHEN tcr.currency = 'CDF' AND COALESCE(p.exchange_rate_used, 0) > 0
              THEN tcr.amount / p.exchange_rate_used ELSE tcr.amount END
       ), 0)::FLOAT AS total
       FROM tenant_credit_refunds tcr
       JOIN tenant_credits tc ON tc.id = tcr.tenant_credit_id AND tc.organization_id = tcr.organization_id AND tc.deleted_at IS NULL
       JOIN payments p ON p.id = tc.source_payment_id AND p.organization_id = tc.organization_id AND p.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = tc.lease_id AND l.organization_id = tc.organization_id
       LEFT JOIN units u ON u.id = l.unit_id AND u.organization_id = tc.organization_id
       WHERE ${creditScope}
         AND tcr.organization_id = $2
         AND tcr.deleted_at IS NULL
         AND tcr.refund_date < $3::DATE`;
    const [invoiceBalance, paymentBalance, tenantCreditBalance, tenantCreditRefundBalance] = await Promise.all([
      this.db.query(invoiceSql, [id, organizationId, start]),
      this.db.query(paymentSql, [id, organizationId, start]),
      this.db.query(tenantCreditSql, [id, organizationId, start]),
      this.db.query(tenantCreditRefundSql, [id, organizationId, start]),
    ]);
    return Number(invoiceBalance.rows[0]?.total ?? 0)
      - Number(paymentBalance.rows[0]?.total ?? 0)
      - Number(tenantCreditBalance.rows[0]?.total ?? 0)
      + Number(tenantCreditRefundBalance.rows[0]?.total ?? 0);
  }

  private statementTenantCreditScope(scope: 'tenant' | 'unit' | 'building') {
    if (scope === 'tenant') return 'tc.tenant_id = $1';
    if (scope === 'unit') return 'l.unit_id = $1';
    return 'u.building_id = $1';
  }

  private async statementTenantCredits(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number, start: string, end: string) {
    const condition = this.statementTenantCreditScope(scope);
    const { rows } = await this.db.query(
      `SELECT tc.id, tc.payment_date, tc.reference, tc.currency, tc.original_amount, tc.remaining_amount, tc.status,
              p.receipt_number, p.payment_method, p.amount_usd, p.amount_cdf, p.total_equivalent_usd,
              CASE WHEN tc.currency = 'CDF' THEN COALESCE(p.total_equivalent_usd, 0) ELSE tc.original_amount END::FLOAT AS statement_amount,
              tc.tenant_id,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              l.lease_number,
              u.number AS unit_number,
              b.name AS building_name
       FROM tenant_credits tc
       JOIN payments p ON p.id = tc.source_payment_id
         AND p.organization_id = tc.organization_id
         AND p.deleted_at IS NULL
       JOIN tenants t ON t.id = tc.tenant_id
         AND t.organization_id = tc.organization_id
         AND t.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = tc.lease_id
         AND l.organization_id = tc.organization_id
         AND l.deleted_at IS NULL
       LEFT JOIN units u ON u.id = l.unit_id
         AND u.organization_id = tc.organization_id
         AND u.deleted_at IS NULL
       LEFT JOIN buildings b ON b.id = u.building_id
         AND b.organization_id = tc.organization_id
         AND b.deleted_at IS NULL
       WHERE ${condition}
         AND tc.organization_id = $2
         AND tc.deleted_at IS NULL
         AND tc.payment_date BETWEEN $3 AND $4
       ORDER BY tc.payment_date ASC, tc.id ASC`,
      [id, organizationId, start, end],
    );
    return rows;
  }

  private async statementTenantCreditRefunds(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number, start: string, end: string) {
    const condition = this.statementTenantCreditScope(scope);
    const { rows } = await this.db.query(
      `SELECT tcr.id, tcr.refund_date, tcr.reference, tcr.receipt_number, tcr.amount, tcr.currency,
              tcr.payment_method, tcr.reason, tcr.status, tc.tenant_id, tc.lease_id,
              CASE WHEN tcr.currency = 'CDF' AND COALESCE(p.exchange_rate_used, 0) > 0
                   THEN tcr.amount / p.exchange_rate_used ELSE tcr.amount END::FLOAT AS statement_amount,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              l.lease_number, u.number AS unit_number, b.name AS building_name
       FROM tenant_credit_refunds tcr
       JOIN tenant_credits tc ON tc.id = tcr.tenant_credit_id
         AND tc.organization_id = tcr.organization_id AND tc.deleted_at IS NULL
       JOIN payments p ON p.id = tc.source_payment_id
         AND p.organization_id = tc.organization_id AND p.deleted_at IS NULL
       JOIN tenants t ON t.id = tc.tenant_id
         AND t.organization_id = tc.organization_id AND t.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = tc.lease_id
         AND l.organization_id = tc.organization_id AND l.deleted_at IS NULL
       LEFT JOIN units u ON u.id = l.unit_id
         AND u.organization_id = tc.organization_id AND u.deleted_at IS NULL
       LEFT JOIN buildings b ON b.id = u.building_id
         AND b.organization_id = tc.organization_id AND b.deleted_at IS NULL
       WHERE ${condition}
         AND tcr.organization_id = $2
         AND tcr.deleted_at IS NULL
         AND tcr.refund_date BETWEEN $3 AND $4
       ORDER BY tcr.refund_date ASC, tcr.id ASC`,
      [id, organizationId, start, end],
    );
    return rows;
  }

  private async statementTenantCreditAllocations(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number, start: string, end: string) {
    const condition = this.statementTenantCreditScope(scope);
    const { rows } = await this.db.query(
      `SELECT tca.id, tca.created_at::DATE AS allocation_date, tca.amount_applied AS amount,
              tca.currency, tc.tenant_id, tc.lease_id, tc.reference AS credit_reference,
              p.receipt_number, i.id AS invoice_id, i.invoice_number,
              l.lease_number, u.number AS unit_number, b.name AS building_name
       FROM tenant_credit_allocations tca
       JOIN tenant_credits tc ON tc.id = tca.tenant_credit_id
         AND tc.organization_id = tca.organization_id AND tc.deleted_at IS NULL
       JOIN payments p ON p.id = tca.payment_id
         AND p.organization_id = tca.organization_id AND p.deleted_at IS NULL
       JOIN invoices i ON i.id = tca.invoice_id
         AND i.organization_id = tca.organization_id AND i.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = tc.lease_id
         AND l.organization_id = tc.organization_id AND l.deleted_at IS NULL
       LEFT JOIN units u ON u.id = l.unit_id
         AND u.organization_id = tc.organization_id AND u.deleted_at IS NULL
       LEFT JOIN buildings b ON b.id = u.building_id
         AND b.organization_id = tc.organization_id AND b.deleted_at IS NULL
       WHERE ${condition}
         AND tca.organization_id = $2
         AND tca.deleted_at IS NULL
         AND tca.created_at::DATE BETWEEN $3::DATE AND $4::DATE
       ORDER BY tca.created_at ASC, tca.id ASC`,
      [id, organizationId, start, end],
    );
    return rows;
  }

  private async statementGuarantees(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number) {
    const condition = scope === 'tenant'
      ? 'l.tenant_id = $1'
      : scope === 'unit'
        ? 'l.unit_id = $1'
        : 'u.building_id = $1';
    const { rows } = await this.db.query(
      `SELECT lg.id, lg.lease_id, lg.amount, COALESCE(lg.paid_amount, 0) AS paid_amount, lg.payment_date, lg.status,
              l.lease_number, l.tenant_id, u.number AS unit_number, b.name AS building_name,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              GREATEST(lg.amount - COALESCE(lg.paid_amount, 0), 0)::FLOAT AS remaining_amount,
              COALESCE(gp.payments, '[]'::JSONB) AS payments
       FROM lease_guarantees lg
       JOIN leases l ON l.id = lg.lease_id
         AND l.organization_id = lg.organization_id AND l.deleted_at IS NULL
       JOIN tenants t ON t.id = l.tenant_id
         AND t.organization_id = l.organization_id AND t.deleted_at IS NULL
       JOIN units u ON u.id = l.unit_id
         AND u.organization_id = l.organization_id AND u.deleted_at IS NULL
       LEFT JOIN buildings b ON b.id = u.building_id
         AND b.organization_id = l.organization_id AND b.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
           'id', p.id,
           'receipt_number', p.receipt_number,
           'payment_date', p.payment_date,
           'amount', p.amount,
           'currency', p.currency,
           'payment_method', p.payment_method,
           'reference', p.reference
         ) ORDER BY p.payment_date, p.id) AS payments
         FROM payments p
         WHERE p.lease_guarantee_id = lg.id
           AND p.organization_id = lg.organization_id
           AND p.deleted_at IS NULL
       ) gp ON TRUE
       WHERE ${condition}
         AND lg.organization_id = $2
         AND lg.deleted_at IS NULL
       ORDER BY l.start_date ASC, lg.id ASC`,
      [id, organizationId],
    );
    return rows;
  }

  private async statementInvoices(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number, start: string, end: string) {
    const condition = this.statementInvoiceScope(scope);
    const sql = scope === 'tenant'
      ? `SELECT i.id, i.invoice_number, i.month, i.year, i.issue_date, i.due_date, i.status, i.total,
              i.last_reminder_at, COALESCE(i.reminder_count, 0)::INT AS reminder_count,
              i.tenant_id, CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '') ELSE TRIM(CONCAT_WS(' ', t.first_name, t.last_name, t.post_name)) END AS tenant_name, t.phone, t.email,
              l.lease_number, u.number AS unit_number,
              COALESCE(s.paid_amount, 0)::FLOAT AS paid_amount,
              COALESCE(s.remaining_amount, i.total)::FLOAT AS remaining_amount
         FROM invoices i
         JOIN tenants t ON t.id = i.tenant_id AND t.organization_id = i.organization_id AND t.deleted_at IS NULL
         LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
         LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
         LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
         WHERE ${condition}
           AND i.organization_id = $2
           AND i.deleted_at IS NULL
           AND i.status NOT IN ('DRAFT', 'CANCELLED')
           AND i.issue_date BETWEEN $3 AND $4
         ORDER BY i.issue_date ASC, i.id ASC`
      : scope === 'unit'
        ? `SELECT i.id, i.invoice_number, i.month, i.year, i.issue_date, i.due_date, i.status, i.total,
              i.last_reminder_at, COALESCE(i.reminder_count, 0)::INT AS reminder_count,
              i.tenant_id, CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '') ELSE TRIM(CONCAT_WS(' ', t.first_name, t.last_name, t.post_name)) END AS tenant_name, t.phone, t.email,
              l.lease_number, u.number AS unit_number, b.name AS building_name,
              COALESCE(s.paid_amount, 0)::FLOAT AS paid_amount,
              COALESCE(s.remaining_amount, i.total)::FLOAT AS remaining_amount
         FROM invoices i
         JOIN tenants t ON t.id = i.tenant_id AND t.organization_id = i.organization_id AND t.deleted_at IS NULL
         LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
         LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
         LEFT JOIN buildings b ON b.id = u.building_id AND b.organization_id = i.organization_id
         LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
         WHERE ${condition}
           AND i.organization_id = $2
           AND i.deleted_at IS NULL
           AND i.status NOT IN ('DRAFT', 'CANCELLED')
           AND i.issue_date BETWEEN $3 AND $4
         ORDER BY i.issue_date ASC, i.id ASC`
        : `SELECT i.id, i.invoice_number, i.month, i.year, i.issue_date, i.due_date, i.status, i.total,
              i.last_reminder_at, COALESCE(i.reminder_count, 0)::INT AS reminder_count,
              i.tenant_id, CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '') ELSE TRIM(CONCAT_WS(' ', t.first_name, t.last_name, t.post_name)) END AS tenant_name, t.phone, t.email,
              l.lease_number, u.number AS unit_number, b.name AS building_name,
              COALESCE(s.paid_amount, 0)::FLOAT AS paid_amount,
              COALESCE(s.remaining_amount, i.total)::FLOAT AS remaining_amount
         FROM invoices i
         JOIN tenants t ON t.id = i.tenant_id AND t.organization_id = i.organization_id AND t.deleted_at IS NULL
         LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
         LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
         LEFT JOIN buildings b ON b.id = COALESCE(i.building_id, u.building_id) AND b.organization_id = i.organization_id
         LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
         WHERE ${condition}
           AND i.organization_id = $2
           AND i.deleted_at IS NULL
           AND i.status NOT IN ('DRAFT', 'CANCELLED')
           AND i.issue_date BETWEEN $3 AND $4
         ORDER BY i.issue_date ASC, i.id ASC`;
    const { rows } = await this.db.query(sql, [id, organizationId, start, end]);
    return this.appendInvoiceItemSummaries(rows);
  }

  private async statementPayments(scope: 'tenant' | 'unit' | 'building', id: number, organizationId: number, start: string, end: string) {
    const condition = this.statementPaymentScope(scope);
    const sql = `WITH scoped_payments AS (
       SELECT p.id, pa.id AS allocation_id, p.payment_date, pa.amount::FLOAT AS amount,
              p.amount::FLOAT AS payment_total, p.payment_method, p.reference, p.receipt_number,
              p.currency, p.total_equivalent_usd, i.invoice_number, i.status AS invoice_status,
              i.id AS invoice_id, i.tenant_id,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              l.lease_number, u.number AS unit_number, b.name AS building_name
       FROM payment_allocations pa
       JOIN payments p ON p.id = pa.payment_id
         AND p.organization_id = pa.organization_id AND p.deleted_at IS NULL
       JOIN invoices i ON i.id = pa.invoice_id
         AND i.organization_id = pa.organization_id AND i.deleted_at IS NULL
       JOIN tenants t ON t.id = i.tenant_id
         AND t.organization_id = i.organization_id AND t.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
       LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
       LEFT JOIN buildings b ON b.id = COALESCE(i.building_id, u.building_id) AND b.organization_id = i.organization_id
       WHERE ${condition}
         AND p.payment_date BETWEEN $3 AND $4
         AND pa.organization_id = $2
         AND pa.deleted_at IS NULL
         AND COALESCE(p.payment_type, 'INVOICE') <> 'TENANT_CREDIT_ALLOCATION'

       UNION ALL

       SELECT p.id, NULL::INT AS allocation_id, p.payment_date, p.amount::FLOAT AS amount,
              p.amount::FLOAT AS payment_total, p.payment_method, p.reference, p.receipt_number,
              p.currency, p.total_equivalent_usd, i.invoice_number, i.status AS invoice_status,
              i.id AS invoice_id, i.tenant_id,
              CASE WHEN t.tenant_type = 'COMPANY' THEN COALESCE(t.company_name, '')
                   ELSE TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, ''), ' ', COALESCE(t.post_name, '')))
              END AS tenant_name,
              l.lease_number, u.number AS unit_number, b.name AS building_name
       FROM payments p
       JOIN invoices i ON i.id = p.invoice_id
         AND i.organization_id = p.organization_id AND i.deleted_at IS NULL
       JOIN tenants t ON t.id = i.tenant_id
         AND t.organization_id = i.organization_id AND t.deleted_at IS NULL
       LEFT JOIN leases l ON l.id = i.lease_id AND l.organization_id = i.organization_id
       LEFT JOIN units u ON u.id = COALESCE(i.unit_id, l.unit_id, t.unit_id) AND u.organization_id = i.organization_id
       LEFT JOIN buildings b ON b.id = COALESCE(i.building_id, u.building_id) AND b.organization_id = i.organization_id
       WHERE ${condition}
         AND p.payment_date BETWEEN $3 AND $4
         AND p.organization_id = $2
         AND p.deleted_at IS NULL
         AND COALESCE(p.payment_type, 'INVOICE') <> 'TENANT_CREDIT_ALLOCATION'
         AND NOT EXISTS (
           SELECT 1 FROM payment_allocations pa
           WHERE pa.payment_id = p.id AND pa.organization_id = p.organization_id AND pa.deleted_at IS NULL
         )
     )
     SELECT * FROM scoped_payments ORDER BY payment_date ASC, id ASC, allocation_id ASC NULLS LAST`;
    const { rows } = await this.db.query(sql, [id, organizationId, start, end]);
    return rows;
  }

  private statementMovements(
    openingBalance: number,
    invoices: Record<string, any>[],
    payments: Record<string, any>[],
    tenantCredits: Record<string, any>[],
    tenantCreditRefunds: Record<string, any>[],
    tenantCreditAllocations: Record<string, any>[],
    currency: string,
    openingDate: string,
  ) {
    const rows = [
      {
        date: openingDate,
        reference: 'OUVERTURE',
        movement_type: 'OPENING',
        label: 'Solde initial',
        debit: 0,
        credit: 0,
        currency,
        running_balance: Number(openingBalance.toFixed(2)),
      },
      ...invoices.map((invoice) => ({
        date: invoice.issue_date,
        reference: invoice.invoice_number,
        movement_type: 'INVOICE',
        label: `Facture ${invoice.invoice_number}${Array.isArray(invoice.items) && invoice.items.length
          ? ` - ${invoice.items.map((item: Record<string, any>) => `${item.description || item.item_type || 'Ligne'} ${Number(item.amount ?? 0).toFixed(2)}`).join(' / ')}`
          : ''}`,
        debit: Number(invoice.total ?? 0),
        credit: 0,
        currency,
        source_id: invoice.id,
        lease_number: invoice.lease_number ?? null,
        unit_number: invoice.unit_number ?? null,
      })),
      ...payments.map((payment) => ({
        date: payment.payment_date,
        reference: payment.receipt_number ?? payment.reference ?? payment.invoice_number,
        movement_type: 'PAYMENT',
        label: `Paiement ${payment.invoice_number ?? payment.receipt_number ?? payment.reference ?? `#${payment.id}`}`,
        debit: 0,
        credit: Number(payment.amount ?? 0),
        currency,
        source_id: payment.id,
        lease_number: payment.lease_number ?? null,
        unit_number: payment.unit_number ?? null,
      })),
      ...tenantCredits.map((credit) => ({
        date: credit.payment_date,
        reference: credit.receipt_number ?? credit.reference ?? `#${credit.id}`,
        movement_type: 'TENANT_CREDIT',
        label: `Crédit locataire ${credit.receipt_number ?? credit.reference ?? `#${credit.id}`}`,
        debit: 0,
        credit: Number(credit.statement_amount ?? credit.original_amount ?? credit.amount ?? 0),
        currency,
        source_id: credit.id,
        lease_number: credit.lease_number ?? null,
        unit_number: credit.unit_number ?? null,
      })),
      ...tenantCreditAllocations.map((allocation) => ({
        date: allocation.allocation_date,
        reference: allocation.receipt_number ?? allocation.credit_reference ?? `#${allocation.id}`,
        movement_type: 'TENANT_CREDIT_ALLOCATION',
        label: `Affectation crédit vers ${allocation.invoice_number ?? `facture #${allocation.invoice_id}`} (${Number(allocation.amount ?? 0).toFixed(2)} ${allocation.currency ?? currency})`,
        debit: 0,
        credit: 0,
        currency: String(allocation.currency ?? currency),
        source_id: allocation.id,
        informational_amount: Number(allocation.amount ?? 0),
        lease_number: allocation.lease_number ?? null,
        unit_number: allocation.unit_number ?? null,
      })),
      ...tenantCreditRefunds.map((refund) => ({
        date: refund.refund_date,
        reference: refund.receipt_number ?? refund.reference ?? `#${refund.id}`,
        movement_type: 'TENANT_CREDIT_REFUND',
        label: `${String(refund.status ?? '').toUpperCase() === 'CANCELLED' ? 'Annulation' : 'Remboursement'} crédit locataire${refund.reason ? ` - ${refund.reason}` : ''}`,
        debit: Number(refund.statement_amount ?? refund.amount ?? 0),
        credit: 0,
        currency,
        source_id: refund.id,
        lease_number: refund.lease_number ?? null,
        unit_number: refund.unit_number ?? null,
      })),
    ].sort((a, b) => {
      const dateDiff = new Date(String(a.date)).getTime() - new Date(String(b.date)).getTime();
      if (dateDiff !== 0) return dateDiff;
      return this.statementMovementOrder(String(a.movement_type)) - this.statementMovementOrder(String(b.movement_type));
    });
    let running = Number(openingBalance ?? 0);
    return rows.map((row, index) => {
      if (index === 0 && row.movement_type === 'OPENING') return row;
      running += Number(row.debit ?? 0) - Number(row.credit ?? 0);
      return { ...row, running_balance: Number(running.toFixed(2)) };
    });
  }

  async availabilityReport() {
    const { rows } = await this.db.query(
      `SELECT b.id AS building_id, b.name AS building_name,
             COUNT(u.id)::INT AS total_units,
             COUNT(*) FILTER (WHERE u.status = 'OCCUPIED')::INT AS occupied_units,
             COUNT(*) FILTER (WHERE u.status = 'VACANT')::INT AS vacant_units,
             COUNT(*) FILTER (WHERE u.status = 'MAINTENANCE')::INT AS maintenance_units,
             COUNT(*) FILTER (WHERE u.status = 'BLOCKED')::INT AS blocked_units,
             COALESCE(SUM(CASE WHEN u.status = 'VACANT' THEN u.monthly_rent ELSE 0 END), 0)::FLOAT AS vacant_potential_rent,
             CASE WHEN COUNT(u.id) > 0 THEN ROUND((COUNT(*) FILTER (WHERE u.status = 'OCCUPIED')::NUMERIC / COUNT(u.id)::NUMERIC) * 100, 2)::FLOAT ELSE 0 END AS occupancy_rate
      FROM buildings b
      JOIN units u ON u.building_id = b.id
      WHERE b.organization_id = $1 AND b.deleted_at IS NULL AND u.deleted_at IS NULL
      GROUP BY b.id, b.name
      ORDER BY b.name
    `,
      [this.context.organizationId()],
    );
    return {
      buildings: rows,
      totals: {
        total_units: rows.reduce((sum, row) => sum + Number(row.total_units), 0),
        occupied_units: rows.reduce((sum, row) => sum + Number(row.occupied_units), 0),
        vacant_units: rows.reduce((sum, row) => sum + Number(row.vacant_units), 0),
        maintenance_units: rows.reduce((sum, row) => sum + Number(row.maintenance_units), 0),
        blocked_units: rows.reduce((sum, row) => sum + Number(row.blocked_units), 0),
        vacant_potential_rent: rows.reduce((sum, row) => sum + Number(row.vacant_potential_rent), 0),
      },
    };
  }

  async overdueReport(buildingId?: number, tenantId?: number) {
    const { rows } = await this.db.query(
      `SELECT i.invoice_number, i.due_date, i.status, i.total,
              COALESCE(s.paid_amount, 0)::FLOAT AS paid_amount,
              COALESCE(s.remaining_amount, i.total)::FLOAT AS remaining_amount,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, b.name AS building_name, u.number AS unit_number
       FROM invoices i
       JOIN tenants t ON t.id = i.tenant_id
       LEFT JOIN units u ON u.id = i.unit_id
       LEFT JOIN buildings b ON b.id = i.building_id
       LEFT JOIN invoice_payment_summary s ON s.invoice_id = i.id
       WHERE i.organization_id = $1
         AND i.deleted_at IS NULL
         AND i.status <> 'PAID'
         AND i.due_date < CURRENT_DATE
         AND ($2::INT IS NULL OR b.id = $2)
         AND ($3::INT IS NULL OR t.id = $3)
       ORDER BY i.due_date, i.invoice_number`,
      [this.context.organizationId(), buildingId ?? null, tenantId ?? null],
    );
    return {
      invoices: rows,
      count: rows.length,
      total_remaining: rows.reduce((sum, row) => sum + Number(row.remaining_amount), 0),
    };
  }

  async exportReport(type: string, id?: number, start?: string, end?: string) {
    if (type === 'building' && id) {
      const report = await this.buildingReport(id, { start, end });
      return { filename: 'rapport-immeuble.csv', rows: [...report.units, ...report.tenants] };
    }
    if (type === 'tenant' && id) {
      const report = await this.tenantReport(id, { start, end });
      return { filename: 'rapport-locataire.csv', rows: [...report.leases, ...report.invoices, ...report.payments] };
    }
    if (type === 'payments') {
      const report = await this.paymentsReport({ start, end });
      return { filename: 'rapport-paiements.csv', rows: report.payments_received };
    }
    if (type === 'overdue') {
      const report = await this.overdueReport();
      return { filename: 'rapport-impayes.csv', rows: report.invoices };
    }
    const report = await this.availabilityReport();
    return { filename: 'rapport-disponibilite.csv', rows: report.buildings };
  }

  async cashReport() {
    const sessions = await this.findAll('cash_sessions', 'opened_at DESC');
    const movements = await this.cashMovements();
    const byCurrency = Object.values(
      movements.reduce<Record<string, { currency: string; amount_in: number; amount_out: number; balance: number }>>((acc, movement) => {
        const currency = String(movement.currency ?? 'USD').toUpperCase();
        acc[currency] ??= { currency, amount_in: 0, amount_out: 0, balance: 0 };
        const amount = Number(movement.amount ?? 0);
        if (movement.type === 'IN') acc[currency].amount_in += amount;
        if (movement.type === 'OUT') acc[currency].amount_out += amount;
        acc[currency].balance = acc[currency].amount_in - acc[currency].amount_out;
        return acc;
      }, {}),
    );
    return {
      sessions,
      movements,
      total_in: movements.filter((m) => m.type === 'IN').reduce((sum, m) => sum + Number(m.amount), 0),
      total_out: movements.filter((m) => m.type === 'OUT').reduce((sum, m) => sum + Number(m.amount), 0),
      by_currency: byCurrency,
      by_category: Object.values(
        movements.reduce<Record<string, { category: string; amount: number }>>((acc, movement) => {
          acc[movement.category] ??= { category: movement.category, amount: 0 };
          acc[movement.category].amount += Number(movement.amount);
          return acc;
        }, {}),
      ),
    };
  }

  async stockReport() {
    const items = await this.stockItems();
    const movements = await this.stockMovements();
    const inventories = await this.stockInventories();
    const alerts = await this.stockAlerts();
    const purchases = await this.stockPurchases();
    const byCategory = Object.values(items.reduce((acc: Record<string, { category: string; quantity: number; value: number }>, item) => {
      const key = String(item.category ?? 'Sans catégorie');
      acc[key] ??= { category: key, quantity: 0, value: 0 };
      acc[key].quantity += Number(item.current_quantity ?? 0);
      acc[key].value += Number(item.current_quantity ?? 0) * Number(item.average_purchase_price ?? item.purchase_price ?? 0);
      return acc;
    }, {}));
    const byStore = Object.values(items.reduce((acc: Record<string, { store: string; quantity: number; value: number }>, item) => {
      const key = String(item.store ?? 'Non renseigné');
      acc[key] ??= { store: key, quantity: 0, value: 0 };
      acc[key].quantity += Number(item.current_quantity ?? 0);
      acc[key].value += Number(item.current_quantity ?? 0) * Number(item.average_purchase_price ?? item.purchase_price ?? 0);
      return acc;
    }, {}));
    return {
      items,
      movements,
      inventories,
      alerts,
      purchases,
      by_category: byCategory,
      by_store: byStore,
      purchases_by_supplier: Object.values(
        purchases.reduce((acc: Record<string, { supplier: string; count: number; amount: number; paid: number; outstanding: number }>, purchase) => {
          const key = String(purchase.supplier_name ?? 'Non renseigne');
          acc[key] ??= { supplier: key, count: 0, amount: 0, paid: 0, outstanding: 0 };
          acc[key].count += 1;
          acc[key].amount += Number(purchase.total_amount ?? 0);
          acc[key].paid += Number(purchase.paid_amount ?? 0);
          acc[key].outstanding += Number(purchase.outstanding_amount ?? 0);
          return acc;
        }, {}),
      ),
      purchases_by_month: Object.values(
        purchases.reduce((acc: Record<string, { period: string; amount: number; paid: number; count: number }>, purchase) => {
          const key = String(purchase.purchase_date).slice(0, 7);
          acc[key] ??= { period: key, amount: 0, paid: 0, count: 0 };
          acc[key].amount += Number(purchase.total_amount ?? 0);
          acc[key].paid += Number(purchase.paid_amount ?? 0);
          acc[key].count += 1;
          return acc;
        }, {}),
      ).sort((a, b) => String(a.period).localeCompare(String(b.period))),
      maintenance_consumption: movements.filter((movement) => movement.source === 'MAINTENANCE'),
      under_minimum: items.filter((item) => item.status === 'ACTIVE' && Number(item.current_quantity) <= Number(item.minimum_quantity) && Number(item.current_quantity) > 0),
      out_of_stock: items.filter((item) => item.status === 'ACTIVE' && Number(item.current_quantity) <= 0),
      inactive: items.filter((item) => item.status !== 'ACTIVE'),
      valuation: items.reduce((sum, item) => sum + Number(item.current_quantity) * Number(item.average_purchase_price ?? item.purchase_price ?? 0), 0),
      supplier_debt: purchases.reduce((sum, purchase) => sum + Number(purchase.outstanding_amount ?? 0), 0),
      pending_receptions: purchases.filter((purchase) => purchase.reception_status !== 'RECEIVED'),
      unpaid_purchases: purchases.filter((purchase) => purchase.payment_status !== 'PAID'),
    };
  }

  async staffReport(start = '2000-01-01', end = '2999-12-31', month?: number, year?: number) {
    const employees = await this.findAll('employees', 'last_name, first_name');
    const advances = await this.salaryAdvances();
    const leaves = await this.leaves(start, end);
    const payrolls = await this.payrolls({ month, year });
    return {
      employees,
      advances: advances.filter((advance) => String(advance.advance_date).slice(0, 10) >= start && String(advance.advance_date).slice(0, 10) <= end),
      leaves,
      payrolls,
      summary: {
        active_employees: employees.filter((employee) => employee.status === 'ACTIVE').length,
        inactive_employees: employees.filter((employee) => employee.status === 'INACTIVE').length,
        advances_total: advances.reduce((sum, advance) => sum + Number(advance.amount), 0),
        payroll_net_total: payrolls.reduce((sum, payroll) => sum + Number(payroll.net_salary), 0),
      },
    };
  }

  async maintenanceReport(filters: { start?: string; end?: string; buildingId?: number; employeeId?: number } = {}) {
    const start = filters.start ?? '2000-01-01';
    const end = filters.end ?? '2999-12-31';
    const { rows } = await this.db.query(
      `SELECT mr.*, b.name AS building_name, u.number AS unit_number,
              CONCAT(e.first_name, ' ', e.last_name) AS technician_name,
              COALESCE(exp.total_expenses, 0)::FLOAT AS expenses_total,
              COALESCE(stock.total_stock_cost, 0)::FLOAT AS stock_cost_total,
              CASE WHEN mr.due_date IS NOT NULL AND mr.status NOT IN ('RESOLVED', 'VALIDATED', 'CLOSED', 'CANCELLED') AND mr.due_date < NOW() THEN TRUE ELSE FALSE END AS is_overdue,
              CASE WHEN mr.resolved_at IS NOT NULL THEN EXTRACT(EPOCH FROM (mr.resolved_at - mr.reported_at)) / 3600 ELSE NULL END AS resolution_hours
       FROM maintenance_requests mr
       LEFT JOIN buildings b ON b.id = mr.building_id
       LEFT JOIN units u ON u.id = mr.unit_id
       LEFT JOIN employees e ON e.id = mr.assigned_employee_id
       LEFT JOIN (
         SELECT maintenance_request_id, SUM(amount) AS total_expenses
         FROM maintenance_expenses
         WHERE organization_id = $5 AND deleted_at IS NULL AND status <> 'REJECTED'
         GROUP BY maintenance_request_id
       ) exp ON exp.maintenance_request_id = mr.id
       LEFT JOIN (
         SELECT maintenance_request_id, SUM(quantity * unit_price) AS total_stock_cost
         FROM stock_movements
         WHERE organization_id = $5 AND deleted_at IS NULL AND maintenance_request_id IS NOT NULL
         GROUP BY maintenance_request_id
       ) stock ON stock.maintenance_request_id = mr.id
       WHERE mr.organization_id = $5 AND mr.deleted_at IS NULL
         AND mr.reported_at::DATE BETWEEN $1::DATE AND $2::DATE
         AND ($3::INT IS NULL OR mr.building_id = $3)
         AND ($4::INT IS NULL OR mr.assigned_employee_id = $4)
       ORDER BY mr.reported_at DESC`,
      [start, end, filters.buildingId ?? null, filters.employeeId ?? null, this.context.organizationId()],
    );
    const [stockConsumed, monthlyExpenses] = await Promise.all([
      this.db.query(
        `SELECT si.code, si.name, SUM(sm.quantity)::FLOAT AS quantity,
                SUM(sm.quantity * sm.unit_price)::FLOAT AS total_cost
         FROM stock_movements sm
         JOIN stock_items si ON si.id = sm.stock_item_id
         JOIN maintenance_requests mr ON mr.id = sm.maintenance_request_id
         WHERE sm.organization_id = $3 AND sm.deleted_at IS NULL
           AND mr.reported_at::DATE BETWEEN $1::DATE AND $2::DATE
         GROUP BY si.id, si.code, si.name
         ORDER BY quantity DESC`,
        [start, end, this.context.organizationId()],
      ),
      this.db.query(
        `SELECT TO_CHAR(me.expense_date, 'YYYY-MM') AS month, SUM(me.amount)::FLOAT AS amount
         FROM maintenance_expenses me
         WHERE me.organization_id = $3 AND me.deleted_at IS NULL AND me.status <> 'REJECTED'
           AND me.expense_date BETWEEN $1::DATE AND $2::DATE
         GROUP BY TO_CHAR(me.expense_date, 'YYYY-MM')
         ORDER BY month`,
        [start, end, this.context.organizationId()],
      ),
    ]);
    const summary = {
      open: rows.filter((row) => !['CLOSED', 'CANCELLED'].includes(row.status)).length,
      in_progress: rows.filter((row) => ['ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'].includes(row.status)).length,
      resolved: rows.filter((row) => ['RESOLVED', 'VALIDATED'].includes(row.status)).length,
      closed: rows.filter((row) => row.status === 'CLOSED').length,
      urgent: rows.filter((row) => row.priority === 'URGENT').length,
      overdue: rows.filter((row) => row.is_overdue).length,
      completed: rows.filter((row) => ['RESOLVED', 'VALIDATED', 'CLOSED'].includes(row.status)).length,
      average_resolution_hours: rows.filter((row) => row.resolution_hours !== null).reduce((sum, row) => sum + Number(row.resolution_hours), 0) / Math.max(rows.filter((row) => row.resolution_hours !== null).length, 1),
      total_cost: rows.reduce((sum, row) => sum + Number(row.expenses_total) + Number(row.stock_cost_total), 0),
      resolution_rate: rows.length ? Math.round((rows.filter((row) => ['RESOLVED', 'VALIDATED', 'CLOSED'].includes(row.status)).length / rows.length) * 100) : 0,
    };
    return {
      requests: rows,
      by_building: Object.values(rows.reduce<Record<string, { building_name: string; count: number; cost: number }>>((acc, row) => {
        const key = row.building_name ?? 'Non lié';
        acc[key] ??= { building_name: key, count: 0, cost: 0 };
        acc[key].count += 1;
        acc[key].cost += Number(row.expenses_total) + Number(row.stock_cost_total);
        return acc;
      }, {})),
      by_unit: Object.values(rows.reduce<Record<string, { building_name: string; unit_number: string; count: number; cost: number }>>((acc, row) => {
        const key = `${row.building_name ?? 'Non lié'} / ${row.unit_number ?? 'Sans unité'}`;
        acc[key] ??= { building_name: row.building_name ?? 'Non lié', unit_number: row.unit_number ?? 'Sans unité', count: 0, cost: 0 };
        acc[key].count += 1;
        acc[key].cost += Number(row.expenses_total) + Number(row.stock_cost_total);
        return acc;
      }, {})),
      by_technician: Object.values(rows.reduce<Record<string, { technician_name: string; count: number; avg_hours: number }>>((acc, row) => {
        const key = row.technician_name ?? row.external_provider ?? 'Non affecté';
        acc[key] ??= { technician_name: key, count: 0, avg_hours: 0 };
        acc[key].count += 1;
        acc[key].avg_hours += Number(row.resolution_hours ?? 0);
        return acc;
      }, {})).map((row) => ({
        ...row,
        avg_hours: row.count ? row.avg_hours / row.count : 0,
        total_cost: rows.filter((current) => (current.technician_name ?? current.external_provider ?? 'Non affecté') === row.technician_name).reduce((sum, current) => sum + Number(current.expenses_total) + Number(current.stock_cost_total), 0),
      })),
      by_category: Object.values(rows.reduce<Record<string, { category: string; count: number; cost: number }>>((acc, row) => {
        acc[row.category] ??= { category: row.category, count: 0, cost: 0 };
        acc[row.category].count += 1;
        acc[row.category].cost += Number(row.expenses_total) + Number(row.stock_cost_total);
        return acc;
      }, {})),
      urgent_requests: rows.filter((row) => row.priority === 'URGENT'),
      overdue_requests: rows.filter((row) => row.is_overdue),
      stock_consumed: stockConsumed.rows,
      monthly_expenses: monthlyExpenses.rows,
      resolution_times: rows.filter((row) => row.resolution_hours !== null).map((row) => ({ request_number: row.request_number, title: row.title, technician: row.technician_name ?? row.external_provider ?? 'Non affecté', resolution_hours: Number(row.resolution_hours ?? 0) })),
      summary,
    };
  }

  private async createStockMovementInTransaction(client: PoolClient, body: Record<string, unknown>) {
    if (body.maintenance_request_id) {
      await this.assertMaintenanceStatus(client, Number(body.maintenance_request_id), ['IN_PROGRESS']);
    }
    const item = await client.query(
      `SELECT * FROM stock_items WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [body.stock_item_id, this.context.organizationId()],
    );
    const itemRow = requireRow(item.rows[0], 'Stock item');
    if (itemRow.status !== 'ACTIVE') throw new BadRequestException('Article stock inactif');
    const type = String(body.type ?? 'OUT');
    const quantity = Number(body.quantity ?? 0);
    if (quantity <= 0) throw new BadRequestException('La quantité doit être positive');
    const before = Number(itemRow.current_quantity);
    const sign = ['IN', 'INVENTORY_GAIN', 'INVENTORY'].includes(type) ? 1 : -1;
    const after = before + sign * quantity;
    if (after < 0) throw new BadRequestException('Stock insuffisant');
    const unitPrice = Number(body.unit_price ?? body.purchase_price ?? itemRow.average_purchase_price ?? itemRow.purchase_price ?? 0);
    const sequencePrefix = sign > 0 ? 'ENT' : type === 'INVENTORY_LOSS' ? 'INV-LOSS' : 'SOR';
    const movementNumber = body.movement_number ?? `${sequencePrefix}-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`;
    const { rows } = await client.query(
      `INSERT INTO stock_movements
       (movement_number, stock_item_id, type, quantity, movement_date, source, reference, notes, created_by, organization_id,
        unit_price, supplier, destination, quantity_before, quantity_after, maintenance_reference, inventory_count_id,
        maintenance_request_id, stock_document_id, reason, attachment_file_name, stock_purchase_id, stock_purchase_receipt_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
       RETURNING *`,
      [
        movementNumber,
        body.stock_item_id,
        type,
        quantity,
        body.movement_date ?? new Date().toISOString().slice(0, 10),
        body.source ?? null,
        body.reference ?? movementNumber,
        body.comment ?? body.notes ?? null,
        this.context.userId() ?? body.created_by ?? 1,
        this.context.organizationId(),
        unitPrice,
        body.supplier ?? null,
        body.destination ?? null,
        before,
        after,
        body.maintenance_reference ?? null,
        body.inventory_count_id ?? null,
        body.maintenance_request_id ?? null,
        body.stock_document_id ?? null,
        body.reason ?? null,
        body.attachment_file_name ?? null,
        body.stock_purchase_id ?? null,
        body.stock_purchase_receipt_id ?? null,
      ],
    );
    await client.query(
      `INSERT INTO stock_movement_history
       (stock_movement_id, action, description, performed_by, organization_id)
       VALUES ($1, 'CREATED', $2, $3, $4)`,
      [rows[0].id, `Mouvement créé depuis ${body.reference ?? movementNumber}`, this.context.userId() ?? 1, this.context.organizationId()],
    );
    const averagePrice =
      sign > 0 && unitPrice > 0 && after > 0
        ? ((before * Number(itemRow.average_purchase_price ?? itemRow.purchase_price ?? 0)) + (quantity * unitPrice)) / after
        : Number(itemRow.average_purchase_price ?? itemRow.purchase_price ?? 0);
    await client.query(
      `UPDATE stock_items
       SET current_quantity = $2,
           average_purchase_price = $3,
           purchase_price = CASE WHEN $4::NUMERIC > 0 THEN $4 ELSE purchase_price END,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $5`,
      [body.stock_item_id, after, averagePrice, unitPrice, this.context.organizationId()],
    );
    await this.syncStockAlerts(client, itemRow, after);
    return rows[0];
  }

  private async syncStockAlerts(client: PoolClient, item: Record<string, unknown>, quantity: number) {
    const organizationId = this.context.organizationId();
    const minimum = Number(item.minimum_quantity ?? 0);
    const level = quantity <= 0 ? 'OUT_OF_STOCK' : quantity <= minimum ? 'LOW_STOCK' : null;
    if (!level) {
      await client.query(
        `UPDATE stock_alerts SET resolved_at = NOW()
         WHERE stock_item_id = $1 AND organization_id = $2 AND resolved_at IS NULL AND deleted_at IS NULL`,
        [item.id, organizationId],
      );
      return;
    }
    await client.query(
      `UPDATE stock_alerts SET resolved_at = NOW()
       WHERE stock_item_id = $1 AND organization_id = $2 AND level <> $3
         AND resolved_at IS NULL AND deleted_at IS NULL`,
      [item.id, organizationId, level],
    );
    const message = level === 'OUT_OF_STOCK'
      ? `L'article ${item.name} est en rupture de stock.`
      : `L'article ${item.name} est sous le seuil de sécurité. Stock actuel : ${quantity} ${item.unit}. Seuil : ${minimum}.`;
    const responsible = await client.query(
      `SELECT id, email FROM app_users
       WHERE organization_id = $1 AND deleted_at IS NULL AND status = 'ACTIVE'
         AND role IN ('ADMIN', 'ACCOUNTANT')
       ORDER BY CASE WHEN role = 'ADMIN' THEN 0 ELSE 1 END, id LIMIT 1`,
      [organizationId],
    );
    const recipient = responsible.rows[0]?.email ?? 'Responsable stock';
    const created = [];
    for (const channel of ['INTERNAL', 'EMAIL', 'WHATSAPP']) {
      const inserted = await client.query(
        `INSERT INTO stock_alerts
         (stock_item_id, level, quantity, minimum_quantity, channel, recipient, message, status, created_by, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'SIMULATED', $8, $9)
         ON CONFLICT DO NOTHING RETURNING id`,
        [item.id, level, quantity, minimum, channel, channel === 'INTERNAL' ? null : recipient, message,
          this.context.userId() ?? 1, organizationId],
      );
      if (inserted.rows[0]) created.push(channel);
    }
    if (created.includes('INTERNAL')) {
      await client.query(
        `INSERT INTO notifications
         (user_id, title, message, priority, source, related_entity_type, related_entity_id,
          link_path, created_by, organization_id)
         SELECT au.id, $1, $2, $3, 'STOCK', 'STOCK_ITEM', $4, $5, $6, $7
         FROM app_users au
         WHERE au.organization_id = $7 AND au.deleted_at IS NULL
           AND au.role IN ('ADMIN', 'ACCOUNTANT')
         LIMIT 5`,
        [level === 'OUT_OF_STOCK' ? 'Rupture de stock' : 'Stock sous seuil', message,
          level === 'OUT_OF_STOCK' ? 'CRITICAL' : 'HIGH', item.id, `/stock/${item.id}`,
          this.context.userId() ?? 1, organizationId],
      );
    }
    if (created.includes('EMAIL')) {
      await client.query(
        `INSERT INTO email_logs
         (recipient, subject, message, status, related_entity_type, related_entity_id, sent_at, created_by, organization_id)
         VALUES ($1, $2, $3, 'SIMULATED', 'STOCK_ITEM', $4, NOW(), $5, $6)`,
        [recipient, level === 'OUT_OF_STOCK' ? 'Rupture de stock' : 'Stock sous seuil', message,
          item.id, this.context.userId() ?? 1, organizationId],
      );
    }
    if (created.includes('WHATSAPP')) {
      await client.query(
        `INSERT INTO whatsapp_logs
         (recipient, message, status, related_entity_type, related_entity_id, sent_at, created_by, organization_id)
         VALUES ($1, $2, 'SIMULATED', 'STOCK_ITEM', $3, NOW(), $4, $5)`,
        [recipient, message, item.id, this.context.userId() ?? 1, organizationId],
      );
    }
  }

  private async createMaintenanceAssignmentCommunications(client: PoolClient, request: Record<string, unknown>, body: Record<string, unknown>) {
    if (!body.employee_id) return;
    const contact = await client.query(
      `SELECT e.email, e.phone, b.name AS building_name, u.number AS unit_number,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name
       FROM employees e
       LEFT JOIN maintenance_requests mr ON mr.id = $1 AND mr.organization_id = $3
       LEFT JOIN buildings b ON b.id = mr.building_id
       LEFT JOIN units u ON u.id = mr.unit_id
       LEFT JOIN tenants t ON t.id = mr.tenant_id
       WHERE e.id = $2 AND e.organization_id = $3 AND e.deleted_at IS NULL`,
      [request.id, body.employee_id, this.context.organizationId()],
    );
    const technician = contact.rows[0];
    if (!technician) return;
    const message = [
      `${request.request_number} - ${request.title}`,
      technician.building_name ? `Immeuble: ${technician.building_name}` : null,
      technician.unit_number ? `Unité: ${technician.unit_number}` : null,
      technician.tenant_name ? `Locataire: ${technician.tenant_name}` : null,
      `Priorité: ${request.priority}`,
      body.planned_date ? `Prévue: ${body.planned_date} ${body.planned_time ?? ''}` : null,
      body.notes ? `Commentaire: ${body.notes}` : null,
    ].filter(Boolean).join('\n');
    const organizationId = this.context.organizationId();
    const createdBy = this.context.userId() ?? 1;
    if (technician.email) {
      await client.query(
        `INSERT INTO notifications
         (user_id, title, message, priority, source, related_entity_type, related_entity_id, link_path, created_by, organization_id)
         VALUES (
           (SELECT au.id FROM app_users au WHERE au.organization_id = $7 AND au.deleted_at IS NULL AND LOWER(au.email) = LOWER($8) LIMIT 1),
           $2, $3, $4, 'MAINTENANCE', 'maintenance_request', $1, $5, $6, $7
         )`,
        [request.id, `Affectation ${request.request_number}`, message, request.priority === 'URGENT' ? 'CRITICAL' : 'NORMAL', `/maintenance/${request.id}`, createdBy, organizationId, technician.email],
      );
      await client.query(
        `INSERT INTO email_logs
         (recipient, subject, message, status, provider_response, related_entity_type, related_entity_id, sent_at, created_by, organization_id)
         VALUES ($1, $2, $3, 'SIMULATED', $4, 'maintenance_request', $5, NOW(), $6, $7)`,
        [technician.email, `Affectation ${request.request_number}`, message, JSON.stringify({ provider: 'LOCAL_SIMULATOR' }), request.id, createdBy, organizationId],
      );
    }
    if (technician.phone) {
      for (const table of ['sms_logs', 'whatsapp_logs']) {
        await client.query(
          `INSERT INTO ${table}
           (recipient, message, status, provider_response, related_entity_type, related_entity_id, sent_at, created_by, organization_id)
           VALUES ($1, $2, 'SIMULATED', $3, 'maintenance_request', $4, NOW(), $5, $6)`,
          [technician.phone, message, JSON.stringify({ provider: 'LOCAL_SIMULATOR' }), request.id, createdBy, organizationId],
        );
      }
    }
  }

  async sendMaintenanceCommunication(id: number, channel: string, body: Record<string, unknown>) {
    return this.db.transaction(async (client) => {
      const request = await this.getMaintenanceCommunicationContext(client, id);
      const communicationChannel = String(channel ?? '').toUpperCase();
      const target = String(body.target ?? 'TENANT').toUpperCase();
      if (!['EMAIL', 'SMS', 'WHATSAPP'].includes(communicationChannel)) throw new BadRequestException('Canal de communication invalide');
      const recipient =
        target === 'TECHNICIAN'
          ? communicationChannel === 'EMAIL'
            ? request.technician_email
            : request.technician_phone
          : communicationChannel === 'EMAIL'
            ? request.tenant_email
            : request.tenant_phone;
      if (!recipient) throw new BadRequestException(target === 'TECHNICIAN' ? 'Coordonnée technicien absente' : 'Coordonnée locataire absente');
      const message = body.message ? String(body.message) : this.defaultMaintenanceMessage(communicationChannel, request, String(body.event ?? 'UPDATE'));
      const result = await this.sendCommunication(communicationChannel, {
        recipient,
        subject: communicationChannel === 'EMAIL' ? `${request.request_number} - ${request.title}` : undefined,
        message,
        related_entity_type: 'maintenance_request',
        related_entity_id: id,
      });
      await this.addMaintenanceTimeline(client, id, 'COMMUNICATION', `Communication ${communicationChannel}`, `${target === 'TECHNICIAN' ? 'Technicien' : 'Locataire'} contacté`);
      return result;
    });
  }

  private async assertMaintenanceStatus(client: PoolClient, id: number, allowed: string[]) {
    const current = await client.query(
      `SELECT status FROM maintenance_requests
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [id, this.context.organizationId()],
    );
    const request = requireRow(current.rows[0], 'Maintenance request');
    if (!allowed.includes(String(request.status))) {
      throw new BadRequestException(`Action impossible pour une maintenance au statut ${request.status}`);
    }
    return request;
  }

  private async notifyMaintenanceResolution(client: PoolClient, id: number, event: 'RESOLVED' | 'CLOSED', comment?: string) {
    const request = await this.getMaintenanceCommunicationContext(client, id);
    const jobs: Array<Promise<unknown>> = [];
    if (request.tenant_email) {
      jobs.push(this.sendCommunication('EMAIL', {
        recipient: request.tenant_email,
        subject: `${request.request_number} - ${event === 'RESOLVED' ? 'Intervention resolue' : 'Intervention cloturee'}`,
        message: this.defaultMaintenanceMessage('EMAIL', request, event, comment),
        related_entity_type: 'maintenance_request',
        related_entity_id: id,
      }));
    }
    if (request.tenant_phone) {
      for (const channel of ['SMS', 'WHATSAPP']) {
        jobs.push(this.sendCommunication(channel, {
          recipient: request.tenant_phone,
          message: this.defaultMaintenanceMessage(channel, request, event, comment),
          related_entity_type: 'maintenance_request',
          related_entity_id: id,
        }));
      }
    }
    await Promise.all(jobs);
  }

  private async getMaintenanceCommunicationContext(client: PoolClient, id: number) {
    const { rows } = await client.query(
      `SELECT mr.id, mr.request_number, mr.title, mr.priority, mr.status, mr.due_date, mr.resolved_at,
              b.name AS building_name, u.number AS unit_number,
              CONCAT(t.first_name, ' ', t.last_name) AS tenant_name, t.email AS tenant_email, t.phone AS tenant_phone,
              CONCAT(e.first_name, ' ', e.last_name) AS technician_name, e.email AS technician_email, e.phone AS technician_phone
       FROM maintenance_requests mr
       LEFT JOIN buildings b ON b.id = mr.building_id
       LEFT JOIN units u ON u.id = mr.unit_id
       LEFT JOIN tenants t ON t.id = mr.tenant_id
       LEFT JOIN employees e ON e.id = mr.assigned_employee_id
       WHERE mr.id = $1 AND mr.organization_id = $2 AND mr.deleted_at IS NULL`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Maintenance request');
  }

  private defaultMaintenanceMessage(channel: string, request: Record<string, unknown>, event: string, comment?: string) {
    const fragments = [
      `${request.request_number} - ${request.title}`,
      request.building_name ? `Immeuble: ${request.building_name}` : null,
      request.unit_number ? `Unité: ${request.unit_number}` : null,
      `Priorité: ${request.priority}`,
      `Statut: ${request.status}`,
      request.technician_name ? `Technicien: ${request.technician_name}` : null,
      event === 'RESOLVED'
        ? `Date résolution: ${request.resolved_at ? String(request.resolved_at).slice(0, 10) : new Date().toISOString().slice(0, 10)}`
        : request.due_date
          ? `Date prévue: ${String(request.due_date).slice(0, 10)}`
          : null,
      comment ? `Commentaire: ${comment}` : null,
    ].filter(Boolean);
    return channel === 'EMAIL' ? `Bonjour,\n${fragments.join('\n')}` : fragments.join(' | ');
  }

  private async createWorkflowInstanceInTransaction(client: PoolClient, body: Record<string, unknown>) {
    const type = String(body.type ?? 'CUSTOM');
    const definition = await client.query(
      `SELECT * FROM workflow_definitions
       WHERE type = $1 AND organization_id = $2 AND deleted_at IS NULL
       ORDER BY id LIMIT 1`,
      [type, this.context.organizationId()],
    );
    const definitionId = definition.rows[0]?.id ?? null;
    const { rows } = await client.query(
      `INSERT INTO workflow_instances
       (workflow_definition_id, type, entity_type, entity_id, title, requester_id, status, comment, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8)
       RETURNING *`,
      [
        definitionId,
        type,
        body.entity_type ?? type,
        body.entity_id ?? null,
        body.title ?? `${type} #${body.entity_id ?? ''}`,
        this.context.userId() ?? body.requester_id ?? null,
        body.comment ?? null,
        this.context.organizationId(),
      ],
    );
    const steps = await client.query(
      `SELECT * FROM workflow_step_definitions
       WHERE workflow_definition_id = $1 AND organization_id = $2 AND deleted_at IS NULL
       ORDER BY step_order`,
      [definitionId, this.context.organizationId()],
    );
    const stepRows = steps.rows.length ? steps.rows : [{ step_order: 1, name: 'Validation', approver_role: 'DIRECTOR', approver_user_id: null }];
    for (const step of stepRows) {
      await client.query(
        `INSERT INTO workflow_steps
         (workflow_instance_id, step_order, name, approver_role, approver_user_id, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [rows[0].id, step.step_order, step.name, step.approver_role, step.approver_user_id, this.context.organizationId()],
      );
    }
    await this.addWorkflowAction(client, rows[0].id, 'CREATED', body.comment ? String(body.comment) : 'Workflow créé');
    return rows[0];
  }

  private async addWorkflowAction(client: PoolClient, workflowInstanceId: number, action: string, comment?: string) {
    await client.query(
      `INSERT INTO workflow_actions (workflow_instance_id, action, comment, acted_by, organization_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [workflowInstanceId, action, comment ?? null, this.context.userId() ?? 1, this.context.organizationId()],
    );
  }

  private async ensureWorkflowStepCanAct(client: PoolClient, workflowInstanceId: number) {
    const { rows } = await client.query(
      `SELECT ws.*
       FROM workflow_steps ws
       JOIN workflow_instances wi ON wi.id = ws.workflow_instance_id
       WHERE ws.workflow_instance_id = $1 AND ws.organization_id = $2 AND wi.status = 'PENDING' AND ws.status = 'PENDING'
       LIMIT 1`,
      [workflowInstanceId, this.context.organizationId()],
    );
    const step = requireRow(rows[0], 'Workflow step');
    if (step.approver_user_id && Number(step.approver_user_id) !== this.context.userId()) throw new BadRequestException('Vous ne pouvez pas valider cette étape');
    if (step.approver_role && step.approver_role !== this.context.user()?.role) throw new BadRequestException('Rôle approbateur requis');
  }

  private async ensureWorkflowApproved(client: PoolClient, workflowInstanceId?: unknown) {
    if (!workflowInstanceId) return;
    const { rows } = await client.query(
      `SELECT status FROM workflow_instances WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [workflowInstanceId, this.context.organizationId()],
    );
    const workflow = requireRow(rows[0], 'Workflow');
    if (workflow.status === 'REJECTED') throw new BadRequestException('Workflow rejeté: action bloquée');
    if (workflow.status !== 'APPROVED') throw new BadRequestException('Workflow en attente: action bloquée');
  }

  private async addMaintenanceTimeline(client: PoolClient, maintenanceRequestId: number, eventType: string, title: string, details?: string) {
    await client.query(
      `INSERT INTO maintenance_timeline (maintenance_request_id, event_type, title, details, created_by, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [maintenanceRequestId, eventType, title, details ?? null, this.context.userId() ?? 1, this.context.organizationId()],
    );
  }

  private async openSession(client: PoolClient) {
    const { rows } = await client.query(`SELECT * FROM cash_sessions WHERE status = 'OPEN' AND organization_id = $1 AND deleted_at IS NULL ORDER BY opened_at DESC LIMIT 1`, [
      this.context.organizationId(),
    ]);
    if (!rows[0]) throw new BadRequestException('Aucune caisse ouverte');
    return rows[0];
  }

  private async ensureNoLeaseConflict(client: PoolClient, unitId: number, startDate: string, endDate: string | null, ignoredLeaseId?: number) {
    const { rows } = await client.query(
      `SELECT l.id
       FROM units target_u
       JOIN units occupied_u
         ON occupied_u.building_id = target_u.building_id
        AND occupied_u.organization_id = target_u.organization_id
        AND occupied_u.deleted_at IS NULL
       JOIN leases l
         ON l.unit_id = occupied_u.id
        AND l.organization_id = target_u.organization_id
       WHERE target_u.id = $1
         AND target_u.organization_id = $2
         AND target_u.deleted_at IS NULL
         AND l.deleted_at IS NULL
         AND l.archived_at IS NULL
         AND l.status = 'ACTIVE'
         AND ($5::INT IS NULL OR l.id <> $5)
         AND (
           target_u.is_building_wide = TRUE
           OR occupied_u.id = target_u.id
           OR occupied_u.is_building_wide = TRUE
         )
         AND daterange(l.start_date, COALESCE(l.end_date, '2999-12-31'::DATE), '[]')
             && daterange($3::DATE, COALESCE($4::DATE, '2999-12-31'::DATE), '[]')
       LIMIT 1`,
      [unitId, this.context.organizationId(), startDate, endDate, ignoredLeaseId ?? null],
    );
    if (rows[0]) throw new BadRequestException('Un bail actif incompatible existe déjà sur cette unité ou cet immeuble pour cette période');
  }

  private async ensureBuildingWideContractUnit(client: PoolClient, organizationId: number, buildingId: number) {
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [organizationId, buildingId]);
    const building = await client.query(
      `SELECT id, name FROM buildings
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [buildingId, organizationId],
    );
    if (!building.rows[0]) throw new BadRequestException('Immeuble introuvable');
    const existing = await client.query(
      `SELECT id FROM units
       WHERE building_id = $1 AND organization_id = $2
         AND is_building_wide = TRUE AND deleted_at IS NULL
       LIMIT 1`,
      [buildingId, organizationId],
    );
    if (existing.rows[0]) return Number(existing.rows[0].id);
    const created = await client.query(
      `INSERT INTO units
         (building_id, number, floor, type, monthly_rent, monthly_syndic_amount, status,
          organization_id, is_building_wide, description)
       VALUES ($1, 'IMMEUBLE ENTIER', 0, 'Immeuble entier', 0, 0, 'VACANT', $2, TRUE,
               'Unite contractuelle interne - ne represente pas une unite physique')
       RETURNING id`,
      [buildingId, organizationId],
    );
    return Number(created.rows[0].id);
  }

  private async refreshBuildingLeaseOccupancy(client: PoolClient, unitId: number, organizationId: number) {
    const unit = await client.query(
      `SELECT building_id FROM units
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [unitId, organizationId],
    );
    if (!unit.rows[0]) return;
    await client.query(
      `UPDATE units candidate
       SET status = CASE
         WHEN EXISTS (
           SELECT 1
           FROM leases l
           JOIN units leased_u ON leased_u.id = l.unit_id
           WHERE l.organization_id = candidate.organization_id
             AND l.status = 'ACTIVE'
             AND l.deleted_at IS NULL
             AND l.archived_at IS NULL
             AND (
               leased_u.id = candidate.id
               OR (leased_u.building_id = candidate.building_id AND leased_u.is_building_wide = TRUE)
             )
         ) THEN 'OCCUPIED'
         ELSE CASE WHEN candidate.status = 'OCCUPIED' THEN 'VACANT' ELSE candidate.status END
       END
       WHERE candidate.building_id = $1
         AND candidate.organization_id = $2
         AND candidate.deleted_at IS NULL`,
      [Number(unit.rows[0].building_id), organizationId],
    );
  }

  private async activateLeaseInTransaction(client: PoolClient, id: number) {
    const lease = await client.query(
      `SELECT * FROM leases WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL AND archived_at IS NULL`,
      [id, this.context.organizationId()],
    );
    const row = requireRow(lease.rows[0], 'Lease');
    await this.ensureNoLeaseConflict(client, Number(row.unit_id), row.start_date, row.end_date, id);
    const { rows } = await client.query(
      `UPDATE leases
       SET status = 'ACTIVE', activated_at = COALESCE(activated_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 RETURNING *`,
      [id, this.context.organizationId()],
    );
    await client.query('UPDATE units SET status = $1 WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL', [
      'OCCUPIED',
      row.unit_id,
      this.context.organizationId(),
    ]);
    await client.query(
      `UPDATE units physical
       SET status = 'OCCUPIED'
       FROM units contractual
       WHERE contractual.id = $1
         AND contractual.organization_id = $2
         AND contractual.is_building_wide = TRUE
         AND physical.building_id = contractual.building_id
         AND physical.organization_id = contractual.organization_id
         AND physical.deleted_at IS NULL
         AND physical.is_building_wide = FALSE`,
      [row.unit_id, this.context.organizationId()],
    );
    await this.refreshBuildingLeaseOccupancy(client, Number(row.unit_id), this.context.organizationId());
    return rows[0];
  }

  private async generateImmediateInitialRentInvoiceIfNeeded(leaseId: number) {
    try {
      const result = await this.automationsService.generateImmediateInitialRentInvoiceForLease(leaseId);
      if (result.status === 'SUCCESS') {
        this.logger.log(`Immediate initial rent invoice generated for lease ${leaseId}: ${result.invoice_number}`);
      }
    } catch (error) {
      this.logger.error(
        `Immediate initial rent invoice failed for lease ${leaseId}: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  private shouldGenerateImmediateInitialRentInvoiceAfterLeaseUpdate(
    current: Record<string, unknown>,
    normalized: { status: string; startDate: string },
    body: Record<string, unknown>,
  ) {
    if (String(normalized.status ?? '').toUpperCase() !== 'ACTIVE') {
      return false;
    }
    const previousStatus = String(current.status ?? '').toUpperCase();
    if (previousStatus !== 'ACTIVE') {
      return true;
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'start_date')) {
      return false;
    }
    return String(current.start_date ?? '').slice(0, 10) !== normalized.startDate;
  }

  private async upsertLeaseGuarantee(client: PoolClient, leaseId: number, guarantee: Record<string, unknown>) {
    const amount = Number(guarantee.amount ?? 0);
    const paidAmount = Number(guarantee.paid_amount ?? 0);
    const status = String(guarantee.status ?? (paidAmount >= amount && amount > 0 ? 'PAID' : paidAmount > 0 ? 'PARTIAL' : 'NOT_PAID'));
    if (await this.tableExists('lease_guarantees')) {
      await client.query(
        `INSERT INTO lease_guarantees (lease_id, amount, paid_amount, payment_date, status, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (lease_id) DO UPDATE SET
           amount = EXCLUDED.amount,
           paid_amount = EXCLUDED.paid_amount,
           payment_date = EXCLUDED.payment_date,
           status = EXCLUDED.status,
           updated_at = NOW()`,
        [leaseId, amount, paidAmount, guarantee.payment_date ?? null, status, this.context.organizationId()],
      );
    }
    await client.query(
      `UPDATE leases
       SET rental_guarantee_amount = $2,
           rental_guarantee_paid = $3,
           rental_guarantee_payment_date = $4,
           rental_guarantee_status = $5,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $6`,
      [leaseId, amount, paidAmount, guarantee.payment_date ?? null, status, this.context.organizationId()],
    );
  }

  private async leaseGuaranteeInTransaction(client: PoolClient, leaseId: number) {
    const { rows } = await client.query(
      `SELECT * FROM lease_guarantees WHERE lease_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [leaseId, this.context.organizationId()],
    );
    return rows[0] ?? null;
  }

  private async nextStockPurchaseNumber(client: PoolClient) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`stock-purchase-${this.context.organizationId()}`]);
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(purchase_number, '[^0-9]', '', 'g'), '')::INT), 0) + 1 AS value
       FROM stock_purchases
       WHERE organization_id = $1`,
      [this.context.organizationId()],
    );
    return `PO-${String(rows[0]?.value ?? 1).padStart(6, '0')}`;
  }

  private async nextStockReceiptNumber(client: PoolClient) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`stock-receipt-${this.context.organizationId()}`]);
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(receipt_number, '[^0-9]', '', 'g'), '')::INT), 0) + 1 AS value
       FROM stock_purchase_receipts
       WHERE organization_id = $1`,
      [this.context.organizationId()],
    );
    return `BR-${String(rows[0]?.value ?? 1).padStart(6, '0')}`;
  }

  private async normalizeStockPurchaseLines(client: PoolClient, lines: Array<Record<string, unknown>>) {
    const normalized: Array<Record<string, unknown>> = [];
    const firstLineByItemId = new Map<number, number>();
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const stockItemId = Number(line.stock_item_id ?? 0);
      const quantity = Number(line.quantity ?? 0);
      const unitPrice = Number(line.unit_price ?? 0);
      if (!stockItemId || quantity <= 0) throw new BadRequestException(`Ligne ${index + 1}: article ou quantite invalide`);
      const firstLine = firstLineByItemId.get(stockItemId);
      if (firstLine) {
        throw new BadRequestException({
          code: 'PURCHASE_ITEM_DUPLICATE',
          message: `Cet article est deja present a la ligne ${firstLine}. Veuillez modifier la quantite sur cette ligne au lieu de l'ajouter une seconde fois.`,
          stock_item_id: stockItemId,
          first_line: firstLine,
          duplicate_line: index + 1,
        });
      }
      firstLineByItemId.set(stockItemId, index + 1);
      const item = await client.query(
        `SELECT id, name, status FROM stock_items WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [stockItemId, this.context.organizationId()],
      );
      const itemRow = requireRow(item.rows[0], `Article ligne ${index + 1}`);
      if (itemRow.status !== 'ACTIVE') throw new BadRequestException(`Ligne ${index + 1}: article inactif`);
      normalized.push({
        stock_item_id: stockItemId,
        quantity,
        unit_price: unitPrice,
        line_total: quantity * unitPrice,
      });
    }
    return normalized;
  }

  private async refreshStockPurchaseStatus(client: PoolClient, purchaseId: number) {
    const lines = await client.query(
      `SELECT quantity, received_quantity FROM stock_purchase_lines
       WHERE stock_purchase_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [purchaseId, this.context.organizationId()],
    );
    const purchase = await client.query(
      `SELECT total_amount, paid_amount, received_at, received_by FROM stock_purchases
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [purchaseId, this.context.organizationId()],
    );
    const purchaseRow = requireRow(purchase.rows[0], 'Stock purchase');
    const totalOrdered = lines.rows.reduce((sum, line) => sum + Number(line.quantity ?? 0), 0);
    const totalReceived = lines.rows.reduce((sum, line) => sum + Number(line.received_quantity ?? 0), 0);
    const receptionStatus = totalReceived <= 0 ? 'PENDING' : totalReceived >= totalOrdered ? 'RECEIVED' : 'PARTIAL';
    const outstandingAmount = Math.max(Number(purchaseRow.total_amount ?? 0) - Number(purchaseRow.paid_amount ?? 0), 0);
    const paymentStatus = outstandingAmount <= 0 && Number(purchaseRow.total_amount ?? 0) > 0 ? 'PAID' : Number(purchaseRow.paid_amount ?? 0) > 0 ? 'PARTIAL' : 'UNPAID';
    const purchaseStatus = receptionStatus === 'RECEIVED' && paymentStatus === 'PAID' ? 'CLOSED' : 'OPEN';
    const receivedAtValue =
      receptionStatus === 'RECEIVED'
        ? purchaseRow.received_at ?? new Date().toISOString()
        : null;
    const receivedByValue =
      receptionStatus === 'RECEIVED'
        ? purchaseRow.received_by ?? (this.context.userId() ?? 1)
        : null;
    const { rows } = await client.query(
      `UPDATE stock_purchases
       SET reception_status = $2,
           payment_status = $3,
           outstanding_amount = $4,
           purchase_status = $5,
           received_at = $6,
           received_by = $7,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $8
       RETURNING *`,
      [
        purchaseId,
        receptionStatus,
        paymentStatus,
        outstandingAmount,
        purchaseStatus,
        receivedAtValue,
        receivedByValue,
        this.context.organizationId(),
      ],
    );
    return rows[0];
  }

  private async nextSupplierCode(client: PoolClient) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`supplier-${this.context.organizationId()}`]);
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(supplier_code, '[^0-9]', '', 'g'), '')::INT), 0) + 1 AS value
       FROM suppliers
       WHERE organization_id = $1`,
      [this.context.organizationId()],
    );
    return `SUP-${String(rows[0]?.value ?? 1).padStart(5, '0')}`;
  }

  private async requireSupplier(client: PoolClient, supplierId: number) {
    if (!supplierId) {
      throw new BadRequestException('Selectionnez un fournisseur.');
    }
    const { rows } = await client.query(
      `SELECT *
       FROM suppliers
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL AND status = 'ACTIVE'`,
      [supplierId, this.context.organizationId()],
    );
    return requireRow(rows[0], 'Supplier');
  }

  private async receiveStockPurchaseInTransaction(
    client: PoolClient,
    purchaseRow: Record<string, any>,
    body: Record<string, unknown>,
    lockedLines?: Array<Record<string, any>>,
  ) {
    if (String(purchaseRow.reception_status ?? '').toUpperCase() === 'RECEIVED') {
      throw new ConflictException('Cet achat a deja ete receptionne');
    }
    const purchaseLines = lockedLines
      ? { rows: lockedLines }
      : await client.query(
          `SELECT spl.*, si.name AS item_name
           FROM stock_purchase_lines spl
           JOIN stock_items si ON si.id = spl.stock_item_id
           WHERE spl.stock_purchase_id = $1 AND spl.organization_id = $2 AND spl.deleted_at IS NULL
           ORDER BY spl.id
           FOR UPDATE`,
          [purchaseRow.id, this.context.organizationId()],
        );
    const lines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
    const linesById = new Map<number, Record<string, unknown>>(purchaseLines.rows.map((line) => [Number(line.id), line]));
    const receiptNumber = await this.nextStockReceiptNumber(client);
    const receipt = await client.query(
      `INSERT INTO stock_purchase_receipts
       (stock_purchase_id, receipt_number, receipt_date, receiver_name, store, notes, created_by, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        purchaseRow.id,
        receiptNumber,
        body.receipt_date ?? new Date().toISOString().slice(0, 10),
        body.receiver_name ?? null,
        body.store ?? purchaseRow.store ?? null,
        body.notes ?? null,
        this.context.userId() ?? 1,
        this.context.organizationId(),
      ],
    );

    for (let index = 0; index < lines.length; index += 1) {
      const entry = lines[index];
      const purchaseLineId = Number(entry.stock_purchase_line_id ?? 0);
      const quantityReceived = Number(entry.quantity_received ?? 0);
      if (!purchaseLineId || quantityReceived <= 0) {
        throw new BadRequestException(`Ligne ${index + 1}: quantite recue invalide`);
      }
      const purchaseLine = linesById.get(purchaseLineId);
      if (!purchaseLine) throw new BadRequestException(`Ligne ${index + 1}: article achat introuvable`);
      const remaining = Number(purchaseLine.quantity) - Number(purchaseLine.received_quantity ?? 0);
      if (quantityReceived > remaining) {
        throw new BadRequestException(`Ligne ${index + 1}: quantite recue superieure au reste a recevoir (${remaining})`);
      }
      await client.query(
        `INSERT INTO stock_purchase_receipt_lines
         (stock_purchase_receipt_id, stock_purchase_line_id, stock_item_id, quantity_received, unit_price, line_total, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          receipt.rows[0].id,
          purchaseLineId,
          purchaseLine.stock_item_id,
          quantityReceived,
          purchaseLine.unit_price,
          quantityReceived * Number(purchaseLine.unit_price ?? 0),
          this.context.organizationId(),
        ],
      );
      await client.query(
        `UPDATE stock_purchase_lines
         SET received_quantity = received_quantity + $3, updated_at = NOW()
         WHERE id = $1 AND stock_purchase_id = $2 AND organization_id = $4`,
        [purchaseLineId, purchaseRow.id, quantityReceived, this.context.organizationId()],
      );
      await this.createStockMovementInTransaction(client, {
        stock_item_id: purchaseLine.stock_item_id,
        type: 'IN',
        quantity: quantityReceived,
        movement_date: receipt.rows[0].receipt_date,
        source: 'PURCHASE_RECEIPT',
        reference: receiptNumber,
        notes: body.notes ?? `Reception achat ${purchaseRow.purchase_number}`,
        unit_price: Number(purchaseLine.unit_price ?? 0),
        stock_purchase_id: purchaseRow.id,
        stock_purchase_receipt_id: receipt.rows[0].id,
      });
    }

    await this.refreshStockPurchaseStatus(client, Number(purchaseRow.id));
    await this.addStockPurchaseTimeline(client, Number(purchaseRow.id), 'RECEIPT', 'Reception de marchandises', `Bon ${receiptNumber} enregistre`);
    return receipt.rows[0];
  }

  private validatePurchaseAttachmentFile(file: { mimetype: string; size: number }) {
    if (Number(file.size ?? 0) > 10 * 1024 * 1024) {
      throw new BadRequestException('Le fichier ne peut pas depasser 10 Mo');
    }
    const mimeType = String(file.mimetype ?? '').toLowerCase();
    if (!this.allowedPurchaseAttachmentMimeTypes.has(mimeType)) {
      throw new BadRequestException('Format de fichier non autorise');
    }
  }

  private purchaseAttachmentStoragePath(purchaseId: number, fileName: string) {
    const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    return `purchases/${this.context.organizationId()}/${purchaseId}/${timestamp}-${this.sanitizeStorageFileName(fileName)}`;
  }

  private async uploadPurchaseAttachmentToStorage(storagePath: string, file: { mimetype: string; buffer: Buffer }) {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.purchaseAttachmentStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        'x-upsert': 'false',
        'content-type': file.mimetype,
      },
      body: file.buffer.buffer.slice(file.buffer.byteOffset, file.buffer.byteOffset + file.buffer.byteLength) as ArrayBuffer,
    });
    if (!response.ok) {
      const details = await response.text();
      throw new BadRequestException(details || `Impossible de televerser la piece jointe (${response.status})`);
    }
  }

  private async deletePurchaseAttachmentStorage(storagePath: string) {
    if (!this.hasStorageConfig()) return;
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.purchaseAttachmentStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
      },
    });
    if (!response.ok && response.status !== 404) {
      const details = await response.text();
      throw new BadRequestException(details || `Impossible de supprimer la piece jointe (${response.status})`);
    }
  }

  private async downloadPurchaseAttachmentStorage(storagePath: string, fileName: string, mimeType: string) {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.purchaseAttachmentStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
      },
    });
    if (!response.ok) {
      throw new BadRequestException(`Piece jointe introuvable (${response.status})`);
    }
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      mimeType: response.headers.get('content-type') ?? mimeType ?? 'application/octet-stream',
      downloadName: fileName,
    };
  }

  private async addStockPurchaseTimeline(client: PoolClient, purchaseId: number, eventType: string, title: string, details?: string) {
    await client.query(
      `INSERT INTO stock_purchase_timeline
       (stock_purchase_id, event_type, title, details, created_by, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [purchaseId, eventType, title, details ?? null, this.context.userId() ?? 1, this.context.organizationId()],
    );
  }

  private async recordStockPurchasePaymentInTransaction(
    client: PoolClient,
    purchaseId: number,
    body: Record<string, unknown>,
    refreshStatus = true,
  ) {
    const purchase = await client.query(
      `SELECT * FROM stock_purchases
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
       FOR UPDATE`,
      [purchaseId, this.context.organizationId()],
    );
    const purchaseRow = requireRow(purchase.rows[0], 'Stock purchase');
    const amount = Number(body.amount ?? 0);
    if (amount <= 0) throw new BadRequestException('Le montant du paiement fournisseur doit etre positif');
    const outstanding = Math.max(Number(purchaseRow.total_amount ?? 0) - Number(purchaseRow.paid_amount ?? 0), 0);
    if (amount > outstanding) throw new BadRequestException(`Le paiement depasse le solde restant (${outstanding.toFixed(2)} USD)`);
    const cashMovement = await this.createCashMovementInTransaction(client, {
      type: 'OUT',
      category: 'STOCK_PURCHASE',
      amount,
      movement_date: body.payment_date ?? new Date().toISOString().slice(0, 10),
      supplier: purchaseRow.supplier_name,
      description: body.notes ?? `Paiement fournisseur ${purchaseRow.purchase_number}`,
      label: `Achat stock ${purchaseRow.purchase_number}`,
      reference: body.reference ?? purchaseRow.purchase_number,
      stock_purchase_id: purchaseId,
    });
    const { rows } = await client.query(
      `INSERT INTO stock_purchase_payments
       (stock_purchase_id, payment_date, amount, payment_method, reference, notes, cash_movement_id, created_by, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        purchaseId,
        body.payment_date ?? new Date().toISOString().slice(0, 10),
        amount,
        body.payment_method ?? purchaseRow.payment_method ?? null,
        body.reference ?? purchaseRow.purchase_number,
        body.notes ?? null,
        cashMovement.id,
        this.context.userId() ?? 1,
        this.context.organizationId(),
      ],
    );
    await client.query(
      `UPDATE stock_purchases
       SET paid_amount = paid_amount + $2,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $3`,
      [purchaseId, amount, this.context.organizationId()],
    );
    if (refreshStatus) {
      await this.refreshStockPurchaseStatus(client, purchaseId);
    } else {
      const paidAmount = Number(purchaseRow.paid_amount ?? 0) + amount;
      const outstandingAmount = Math.max(Number(purchaseRow.total_amount ?? 0) - paidAmount, 0);
      const paymentStatus = outstandingAmount <= 0 && Number(purchaseRow.total_amount ?? 0) > 0 ? 'PAID' : paidAmount > 0 ? 'PARTIAL' : 'UNPAID';
      await client.query(
        `UPDATE stock_purchases
         SET payment_status = $2, outstanding_amount = $3, updated_at = NOW()
         WHERE id = $1 AND organization_id = $4`,
        [purchaseId, paymentStatus, outstandingAmount, this.context.organizationId()],
      );
    }
    return { ...rows[0], cash_movement_id: cashMovement.id };
  }

  private normalizeVariables(value: unknown) {
    if (Array.isArray(value)) return JSON.stringify(value);
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return JSON.stringify(Array.isArray(parsed) ? parsed : []);
      } catch {
        return JSON.stringify(value.split(',').map((item) => item.trim()).filter(Boolean));
      }
    }
    return JSON.stringify([]);
  }

  private objectValue(value: unknown) {
    if (!value) return {};
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as Record<string, unknown>;
      } catch {
        return {};
      }
    }
    if (typeof value === 'object') return value as Record<string, unknown>;
    return {};
  }

  private logTableFor(channel: string) {
    const key = channel.toUpperCase();
    if (key === 'EMAIL') return 'email_logs';
    if (key === 'SMS') return 'sms_logs';
    if (key === 'WHATSAPP') return 'whatsapp_logs';
    throw new BadRequestException('Canal non supporte');
  }

  private async activeTemplate(code: string, channel: string) {
    const { rows } = await this.db.query(
      `SELECT * FROM message_templates
       WHERE organization_id = $1 AND deleted_at IS NULL AND status = 'ACTIVE' AND code = $2 AND channel = $3`,
      [this.context.organizationId(), code, channel.toUpperCase()],
    );
    return requireRow(rows[0], 'Message template');
  }

  private renderTemplate(template: string, variables: Record<string, unknown>) {
    return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => String(variables[key] ?? ''));
  }

  private normalizeLeasePayload(body: Record<string, unknown>, options?: { requireBusinessActivity?: boolean; forceInitialGuaranteeUnpaid?: boolean }) {
    const tenantId = Number(body.tenant_id ?? body.tenantId ?? 0);
    const unitId = Number(body.unit_id ?? body.unitId ?? 0);
    const startDate = this.normalizeLeasePayloadDate(body.start_date, 'start_date', true);
    const endDateValue = this.normalizeLeasePayloadDate(body.end_date, 'end_date');
    if (!tenantId) throw new BadRequestException('Locataire requis');
    if (!unitId) throw new BadRequestException('Unite requise');
    if (!startDate) throw new BadRequestException('Date de debut requise');

    const monthlyRent = Number(body.monthly_rent ?? 0);
    const maintenanceFeeAmount = Number(body.maintenance_fee_amount ?? 0);
    const monthlySyndicAmount = Number(body.monthly_syndic_amount ?? 0);
    const otherChargesAmount = Number(body.other_charges_amount ?? 0);
    const guaranteeMonths = Number(body.guarantee_months ?? 0);
    const rentGuaranteeBaseAmount = monthlyRent + maintenanceFeeAmount;
    const leaseTotalAmount = monthlyRent + maintenanceFeeAmount + monthlySyndicAmount + otherChargesAmount;
    const guaranteeAmount = rentGuaranteeBaseAmount * guaranteeMonths;
    const forceInitialGuaranteeUnpaid = options?.forceInitialGuaranteeUnpaid === true;
    const guaranteePaid = forceInitialGuaranteeUnpaid ? 0 : Number(body.rental_guarantee_paid ?? body.guarantee_paid ?? 0);
    const leaseUsage = this.normalizeLeaseUsageCode(body.lease_usage);
    const leaseActivityDescription = body.lease_activity_description ? String(body.lease_activity_description).trim() : null;
    const contractNote = this.normalizeOptionalMultilineText(body.contract_note);
    const billingFrequencyMonths = this.normalizeLeaseBillingFrequency(body.billing_frequency_months);
    const guaranteePaymentDateValue = forceInitialGuaranteeUnpaid
      ? null
      : this.normalizeLeasePayloadDate(body.rental_guarantee_payment_date ?? body.guarantee_payment_date, 'rental_guarantee_payment_date');
    const rawGuaranteeStatus = forceInitialGuaranteeUnpaid ? 'NOT_PAID' : String(body.rental_guarantee_status ?? body.guarantee_status ?? '').trim().toUpperCase();
    const guaranteeMarkedPaid = rawGuaranteeStatus === 'PAID' || guaranteePaid > 0;

    const requireBusinessActivity = options?.requireBusinessActivity ?? true;
    if (requireBusinessActivity && (leaseUsage === 'COMMERCIAL' || leaseUsage === 'PROFESSIONAL' || leaseUsage === 'MIXED') && !leaseActivityDescription) {
      throw new BadRequestException("Activite ou destination des lieux requise");
    }

    if (guaranteeMarkedPaid && !guaranteePaymentDateValue) {
      throw new BadRequestException('Date de paiement de la garantie requise');
    }

    const guaranteePaymentDate = guaranteeMarkedPaid ? guaranteePaymentDateValue : null;
    const guaranteeStatus = guaranteeMarkedPaid
      ? (guaranteePaid >= guaranteeAmount ? 'PAID' : 'PARTIAL')
      : 'NOT_PAID';

    return {
      tenantId,
      unitId,
      startDate,
      endDate: endDateValue,
      monthlyRent,
      maintenanceFeeAmount,
      monthlySyndicAmount,
      otherChargesAmount,
      leaseTotalAmount,
      guaranteeMonths,
      guaranteeAmount,
      guaranteePaid: guaranteeMarkedPaid ? guaranteePaid : 0,
      guaranteePaymentDate,
      guaranteeStatus,
      noticeMonths: Number(body.notice_months ?? 0),
      signaturePlace: body.signature_place ? String(body.signature_place).trim() : null,
      signatureDate: this.normalizeLeasePayloadDate(body.signature_date, 'signature_date'),
      leaseUsage,
      leaseActivityDescription,
      contractTemplateCode: this.resolveLeaseTemplateCodeForPersistence(leaseUsage, body.contract_template_code),
      contractFileName: body.contract_file_name ? String(body.contract_file_name).trim() : null,
      contractFileUrl: body.contract_file_url ? String(body.contract_file_url).trim() : null,
      notes: body.notes ? String(body.notes) : null,
      contractNote,
      billingFrequencyMonths,
      status: String(body.status ?? 'DRAFT'),
    };
  }

  private normalizeLeaseBillingFrequency(value: unknown) {
    const raw = value === undefined || value === null || value === '' ? 1 : Number(value);
    if (!Number.isInteger(raw) || raw < 1 || raw > 12) {
      throw new BadRequestException('Periodicite de paiement du loyer invalide');
    }
    return raw;
  }

  private normalizeOptionalMultilineText(value: unknown) {
    if (value === undefined || value === null) return null;
    const normalized = String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    return normalized ? normalized : null;
  }

  private normalizeLeasePayloadDate(value: unknown, fieldName: string, required = false) {
    if (value === undefined || value === null || value === '') {
      if (required) throw new BadRequestException(`Date requise pour ${fieldName}`);
      return null;
    }

    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        throw new BadRequestException(`Date invalide pour ${fieldName}`);
      }
      return value.toISOString().slice(0, 10);
    }

    const raw = String(value).trim();
    if (!raw) {
      if (required) throw new BadRequestException(`Date requise pour ${fieldName}`);
      return null;
    }

    const isoDate = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0];
    if (isoDate) return isoDate;

    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Date invalide pour ${fieldName}`);
    }

    return parsed.toISOString().slice(0, 10);
  }

  private async activeLeaseContractTemplate(client: PoolClient, code: string) {
    const { rows } = await client.query(
      `SELECT *
       FROM lease_contract_templates
       WHERE organization_id = $1
         AND code = $2
         AND is_active = TRUE
         AND deleted_at IS NULL
       ORDER BY version DESC, id DESC
       LIMIT 1`,
      [this.context.organizationId(), code],
    );
    if (!rows[0]) {
    switch (String(code).trim().toUpperCase()) {
        case 'LEASE_COMMERCIAL':
          throw new BadRequestException("Le modèle de contrat commercial n'est pas configuré pour cette organisation.");
        case 'LEASE_PROFESSIONAL':
          throw new BadRequestException("Le modèle de contrat professionnel n'est pas configuré pour cette organisation.");
        case 'LEASE_MIXED':
          throw new BadRequestException("Le modèle de contrat mixte n'est pas configuré pour cette organisation.");
        case 'LEASE_RESIDENTIAL':
          throw new BadRequestException("Le modèle de contrat résidentiel n'est pas configuré pour cette organisation.");
        default:
          throw new BadRequestException(`Aucun modele de contrat actif ${code} n'est configure pour l'organisation ${this.context.organizationId()}.`);
      }
    }
    return rows[0];
  }

  private async activeLeaseContractTemplateVersion(code: string) {
    const { rows } = await this.db.query(
      `SELECT version
       FROM lease_contract_templates
       WHERE organization_id = $1
         AND code = $2
         AND is_active = TRUE
         AND deleted_at IS NULL
       ORDER BY version DESC, id DESC
       LIMIT 1`,
      [this.context.organizationId(), code],
    );
    return rows[0]?.version ?? null;
  }

  private async tableHasColumn(client: PoolClient, tableName: string, columnName: string) {
    const { rows } = await client.query(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = $1
         AND column_name = $2
       LIMIT 1`,
      [tableName, columnName],
    );
    return Boolean(rows[0]);
  }

  private async tableExists(tableName: string) {
    const { rows } = await this.db.query(
      `SELECT 1
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = $1
       LIMIT 1`,
      [tableName],
    );
    return Boolean(rows[0]);
  }

  private async columnExists(tableName: string, columnName: string) {
    const { rows } = await this.db.query(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = $1
         AND column_name = $2
       LIMIT 1`,
      [tableName, columnName],
    );
    return Boolean(rows[0]);
  }

  private async optionalColumnExpression(tableName: string, columnName: string, alias: string) {
    return (await this.columnExists(tableName, columnName)) ? `${alias}.${columnName}` : 'NULL';
  }

  private async optionalColumnSelects(tableName: string, columnNames: string[], alias: string) {
    const entries = await Promise.all(columnNames.map(async (columnName) => [
      columnName,
      (await this.columnExists(tableName, columnName)) ? `${alias}.${columnName} AS ${columnName}` : `NULL AS ${columnName}`,
    ] as const));
    return Object.fromEntries(entries) as Record<string, string>;
  }

  private resolveLeaseTemplateCodeForUsage(value: unknown) {
    switch (this.normalizeLeaseUsageCode(value)) {
      case 'COMMERCIAL':
        return 'LEASE_COMMERCIAL';
      case 'PROFESSIONAL':
        return 'LEASE_PROFESSIONAL';
      case 'MIXED':
        return 'LEASE_MIXED';
      case 'RESIDENTIAL':
      default:
        return 'LEASE_RESIDENTIAL';
    }
  }

  private resolveLeaseTemplateCodeForPersistence(usage: string, explicitValue: unknown) {
    const mappedCode = this.resolveLeaseTemplateCodeForUsage(usage);
    if (mappedCode) return mappedCode;
    const explicitCode = explicitValue ? String(explicitValue).trim() : '';
    return explicitCode || null;
  }

  private missingLeaseTemplateMessage(usage: unknown) {
    switch (this.normalizeLeaseUsageCode(usage)) {
      case 'COMMERCIAL':
        return "Le modèle de contrat commercial n'est pas configuré pour cette organisation.";
      case 'PROFESSIONAL':
        return "Le modèle de contrat professionnel n'est pas configuré pour cette organisation.";
      case 'MIXED':
        return "Aucun modèle de contrat mixte n'est encore configuré pour cette organisation.";
      case 'RESIDENTIAL':
      default:
        return "Le modèle de contrat résidentiel n'est pas configuré pour cette organisation.";
    }
  }

  private leasePdfV9Enabled() {
    return String(process.env.LEASE_PDF_V9_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  }

  private logLeasePdfV9(step: string, payload: Record<string, unknown>) {
    this.logger.log(`[LEASE_PDF_V9] ${step} ${JSON.stringify(payload)}`);
  }

  private mapLeasePdfV9Error(error: any) {
    if (error instanceof HttpException) {
      return error;
    }
    const persistError = new InternalServerErrorException({
      code: 'PDF_GENERATION_PERSIST_FAILED',
      message: error?.message || 'Lease PDF generation failed',
    });
    (persistError as any).cause = error;
    return persistError;
  }

  private buildLeaseContractSnapshot(lease: Record<string, any>, company: Record<string, any>, generatedAt = new Date()) {
    const totalMonthly = Number(lease.lease_total_amount ?? 0);
    const guaranteeMonths = Number(lease.guarantee_months ?? company.default_guarantee_months ?? 0);
    const guaranteeAmount = Number(lease.rental_guarantee_amount ?? lease.guarantee?.amount ?? 0);
    const rentAmount = Number(lease.monthly_rent ?? 0);
    const maintenanceFeeAmount = Number(lease.maintenance_fee_amount ?? 0);
    const contractNote = this.normalizeOptionalMultilineText(lease.contract_note);
    const guaranteeBaseAmount = rentAmount + maintenanceFeeAmount;
    const durationMonths = this.leaseDurationMonths(lease.start_date, lease.end_date) || Number(company.default_lease_duration_months ?? 0);
    const usageCode = this.normalizeLeaseUsageCode(lease.lease_usage ?? company.default_lease_usage ?? lease.usage_type);
    const usageLabel = this.leaseUsageLabel(usageCode);
    const activityDescription = String(lease.lease_activity_description ?? '').trim();
    const destinationPhrase = activityDescription
      ? `Les lieux loués sont exclusivement destinés à l'exercice de ${usageCode === 'COMMERCIAL' ? "l'activité commerciale" : usageCode === 'PROFESSIONAL' ? "l'activité professionnelle" : usageCode === 'MIXED' ? "l'activité mixte" : "l'usage"} déclarée par le Preneur : ${activityDescription}.`
      : `Les lieux loués sont destinés à un usage ${usageLabel.toLowerCase()}.`;
    const isCompanyTenant = String(lease.tenant_type ?? 'PHYSICAL') === 'COMPANY';
    const bedroomCount = Number(lease.bedrooms_count ?? 0);
    const parkingCount = Math.max(Number(lease.parking_spaces_count ?? 0), lease.has_parking ? 1 : 0);
    const lessorName = company.company_legal_name ?? company.legal_name ?? company.company_name ?? 'NG Property ERP';
    const representativeFullName = [company.legal_representative_name].filter(Boolean).join(' ').trim();
    const tenantRepresentative = [
      lease.legal_representative_name,
      lease.representative_post_name,
      lease.representative_first_name,
    ].filter(Boolean).join(' ').trim();
    const tenantFullName = [lease.first_name, lease.last_name, lease.post_name].filter(Boolean).join(' ').trim();
    const buildingAddressParts = [lease.building_address, lease.building_commune, lease.building_neighborhood, lease.building_city].filter(Boolean);
    const companyAddressParts = [company.company_address ?? company.address ?? '', company.company_commune ?? '', company.company_city ?? '', company.company_country ?? ''].filter(Boolean);
    const tenantAddressParts = [lease.tenant_address ?? '', lease.tenant_commune ?? '', lease.tenant_city ?? '', lease.tenant_country ?? ''].filter(Boolean);
    const physicalPresentation = [
      `Monsieur/Madame ${tenantFullName || lease.tenant_name}`,
      lease.id_document_type ? `titulaire de la piece d'identite ${lease.id_document_type}` : null,
      lease.id_number ? `numero ${lease.id_number}` : null,
      lease.tenant_address ? `domicilie(e) a ${lease.tenant_address}` : null,
      lease.tenant_commune ? `commune ${lease.tenant_commune}` : null,
      lease.tenant_city ? `ville ${lease.tenant_city}` : null,
      lease.tenant_country ? `pays ${lease.tenant_country}` : null,
    ].filter(Boolean).join(', ');
    const companyPresentation = [
      `${lease.company_name || lease.tenant_name || ''}, ${lease.legal_form || ''} / inscrite au Registre du Commerce et du Crédit Mobilier de la Ville de Kinshasa sous le numéro RCCM : ${lease.rccm || ''}, ainsi qu’au Registre du Ministère de l’Economie Nationale sous le numéro Id. Nat. : ${lease.national_id_number || ''}, dont le Siège social est sis, ${lease.tenant_address || ''} dans la Commune de ${lease.tenant_commune || ''}, à ${lease.tenant_city || ''} en République Démocratique du Congo ici représentée par Monsieur ${tenantRepresentative || ''} son ${lease.legal_representative_role || ''};`,
    ].filter(Boolean).join(' ');
    const apartmentLabel = lease.is_furnished ? 'Meublé' : 'Non Meublé';
    const isBuildingWide = lease.is_building_wide === true || String(lease.is_building_wide).toLowerCase() === 'true';
    const buildingUnitCount = Math.max(0, Number(lease.building_unit_count ?? 0));
    const propertyComposition = buildingUnitCount > 0
      ? `Ensemble des ${buildingUnitCount} unité(s) physiques, parties communes, dépendances et équipements expressément inclus dans le présent bail`
      : 'Ensemble des unités privatives, parties communes, dépendances et équipements expressément inclus dans le présent bail';
    const propertyLeaseDescription = isBuildingWide
      ? `Le Bailleur donne à bail au Preneur, qui accepte, l’intégralité de l’immeuble dénommé « ${lease.building_name ?? ''} », situé à ${buildingAddressParts.join(', ')}, comprenant l’ensemble de ses unités privatives, parties communes, dépendances et équipements expressément inclus dans le présent bail.`
      : `Le Bailleur donne à bail au Preneur, qui accepte, l’unité ${lease.unit_number ?? ''}, située dans l’immeuble ${lease.building_name ?? ''}, à l’adresse suivante : ${buildingAddressParts.join(', ')}.`;
    const propertyVisitAcknowledgement = isBuildingWide
      ? 'Le Preneur reconnaît avoir visité l’immeuble loué, ses unités, parties communes et dépendances, et les connaître parfaitement.'
      : 'Le Preneur reconnaît avoir visité les lieux loués et les connaître parfaitement, sans qu’il soit nécessaire d’en faire une description plus détaillée.';
    const tenantPhysicalNote = '';
    const signatureDate = lease.signature_date
      ? this.formatDate(lease.signature_date)
      : formatDateInTimeZone(generatedAt, 'Africa/Kinshasa');
    const leaseStartDate = this.formatDate(lease.start_date);
    const leaseEndDate = this.formatDate(lease.end_date) || this.formatDate(new Date().toISOString().slice(0, 10));
    const otherChargesAmount = Number(lease.other_charges_amount ?? 0);
    const rentBreakdown = [
      rentAmount > 0 ? `• ${this.formatMoney(rentAmount)} USD loyer de base` : null,
      maintenanceFeeAmount > 0 ? `• ${this.formatMoney(maintenanceFeeAmount)} USD frais d'entretien` : null,
      Number(lease.monthly_syndic_amount ?? 0) > 0 ? `• ${this.formatMoney(lease.monthly_syndic_amount)} USD syndic` : null,
      otherChargesAmount > 0 ? `• ${this.formatMoney(otherChargesAmount)} USD autres charges` : null,
    ].filter(Boolean).join('\n');
    const leaseDurationText = durationMonths > 0 ? `${durationMonths} mois` : 'duree en cours';
    const bedroomCountText = this.frenchNumberWord(bedroomCount);
    const monthlySectionLines = [
      `Le loyer mensuel du local est constitué de ${this.formatMoney(totalMonthly)} USD le mois dont :`,
      rentAmount > 0 ? `${this.formatMoney(rentAmount)} USD loyer de base` : null,
      maintenanceFeeAmount > 0 ? `${this.formatMoney(maintenanceFeeAmount)} USD frais d'entretien` : null,
      Number(lease.monthly_syndic_amount ?? 0) > 0 ? `${this.formatMoney(lease.monthly_syndic_amount)} USD syndic` : null,
      otherChargesAmount > 0 ? `${this.formatMoney(otherChargesAmount)} USD autres charges` : null,
    ].filter(Boolean).join('\n');
    const guaranteeSection = `La garantie locative équivaut à ${guaranteeMonths} mois (= (${this.formatMoney(rentAmount)} + ${this.formatMoney(maintenanceFeeAmount)}) x ${guaranteeMonths})`;
    const autresChargesLigne = otherChargesAmount > 0 ? `- Autres charges : ${this.formatMoney(otherChargesAmount)} USD` : '';
    const landlordSigle = String(company.company_acronym ?? '').trim();
    const landlordLegalForm = String(company.company_legal_form ?? '').trim();
    const tenantLegalForm = String(lease.legal_form ?? '').trim();
    const tenantCompanyName = String(lease.company_name ?? lease.tenant_name ?? '').trim();
    const nombreParkingsPhrase = parkingCount > 0
      ? `Un total de ${parkingCount} emplacement(s) de parking est réservé au Preneur.`
      : 'Aucun emplacement de parking n’est réservé au titre du présent bail, sauf accord contraire écrit des Parties.';
    const tenantIdentificationParagraph = isCompanyTenant
      ? `« ${tenantCompanyName}${tenantLegalForm ? `, ${tenantLegalForm}` : ''}${lease.rccm ? `, immatriculée au Registre du Commerce et du Crédit Mobilier sous le numéro ${lease.rccm}` : ''}${lease.national_id_number ? `, enregistrée à l’Identification Nationale sous le numéro ${lease.national_id_number}` : ''}${tenantAddressParts.length ? `, dont le siège social est établi à ${tenantAddressParts.join(', ')}` : ''}${tenantRepresentative ? `, représentée par ${tenantRepresentative}` : ''}${lease.legal_representative_role ? `, agissant en qualité de ${lease.legal_representative_role}` : ''} »`
      : `« Monsieur/Madame ${tenantFullName || lease.tenant_name}${lease.id_document_type ? `, titulaire de ${lease.id_document_type}` : ''}${lease.id_number ? ` numéro ${lease.id_number}` : ''}${tenantAddressParts.length ? `, domicilié(e) à ${tenantAddressParts.join(', ')}` : ''} »`;

    return {
      LANDLORD_NAME: lessorName,
      LANDLORD_ACRONYM: company.company_acronym ?? '',
      LANDLORD_LEGAL_FORM: company.company_legal_form ?? '',
      LANDLORD_RCCM: company.company_rccm ?? '',
      LANDLORD_NATIONAL_ID: company.company_national_id ?? '',
      LANDLORD_TAX_ID: company.company_tax_id ?? '',
      LANDLORD_ADDRESS: company.company_address ?? company.address ?? '',
      LANDLORD_COMMUNE: company.company_commune ?? '',
      LANDLORD_CITY: company.company_city ?? '',
      LANDLORD_COUNTRY: company.company_country ?? '',
      LANDLORD_REPRESENTATIVE_NAME: representativeFullName,
      LANDLORD_REPRESENTATIVE: representativeFullName,
      LANDLORD_REPRESENTATIVE_CIVILITY: company.legal_representative_civility ?? '',
      LANDLORD_REPRESENTATIVE_TITLE: company.legal_representative_title ?? '',
      LANDLORD_PRESENTATION: [
        lessorName,
        company.company_legal_form ? `${company.company_legal_form}` : null,
        company.company_rccm ? `RCCM ${company.company_rccm}` : null,
        company.company_national_id ? `ID Nat ${company.company_national_id}` : null,
        (company.company_address ?? company.address) ? `adresse ${company.company_address ?? company.address}` : null,
        representativeFullName ? `representee par ${representativeFullName}` : null,
        company.legal_representative_title ? `en qualite de ${company.legal_representative_title}` : null,
      ].filter(Boolean).join(', '),
      TENANT_NAME: isCompanyTenant ? (lease.company_name ?? lease.tenant_name) : (tenantFullName || lease.tenant_name),
      TENANT_CIVILITY: lease.civility ?? '',
      TENANT_LEGAL_FORM: lease.legal_form ?? '',
      TENANT_RCCM: lease.rccm ?? '',
      TENANT_ID: lease.national_id_number ?? lease.id_number ?? '',
      TENANT_ADDRESS: lease.tenant_address ?? '',
      TENANT_COMMUNE: lease.tenant_commune ?? '',
      TENANT_CITY: lease.tenant_city ?? '',
      TENANT_COUNTRY: lease.tenant_country ?? '',
      TENANT_REPRESENTATIVE_NAME: tenantRepresentative,
      TENANT_REPRESENTATIVE_CIVILITY: lease.legal_representative_civility ?? '',
      TENANT_REPRESENTATIVE_TITLE: lease.legal_representative_role ?? '',
      TENANT_PRESENTATION: isCompanyTenant ? companyPresentation : physicalPresentation,
      TENANT_PHYSICAL_NOTE: tenantPhysicalNote,
      BUILDING_NAME: lease.building_name ?? '',
      BUILDING_ADDRESS: lease.building_address ?? '',
      BUILDING_COMMUNE: lease.building_commune ?? '',
      BUILDING_NEIGHBORHOOD: lease.building_neighborhood ?? '',
      BUILDING_CITY: lease.building_city ?? '',
      UNIT_NUMBER: lease.unit_number ?? '',
      PROPERTY_SCOPE: isBuildingWide ? 'BUILDING' : 'UNIT',
      PROPERTY_NATURE: isBuildingWide ? 'Immeuble entier' : 'Unité / appartement',
      PROPERTY_COMPOSITION: propertyComposition,
      PROPERTY_LEASE_DESCRIPTION: propertyLeaseDescription,
      PROPERTY_VISIT_ACKNOWLEDGEMENT: propertyVisitAcknowledgement,
      BUILDING_UNIT_COUNT: String(buildingUnitCount),
      UNIT_FURNISHING: apartmentLabel,
      APARTMENT_LABEL: apartmentLabel,
      BEDROOM_COUNT: String(bedroomCount),
      PARKING_COUNT: String(parkingCount),
      BEDROOM_COUNT_TEXT: bedroomCountText,
      START_DATE: leaseStartDate,
      END_DATE: leaseEndDate,
      LEASE_DURATION_TEXT: leaseDurationText,
      NOTICE_MONTHS: String(lease.notice_months ?? company.default_notice_months ?? 0),
      MONTHLY_RENT: this.formatMoney(lease.monthly_rent),
      MAINTENANCE_AMOUNT: this.formatMoney(lease.maintenance_fee_amount),
      SYNDIC_AMOUNT: this.formatMoney(lease.monthly_syndic_amount),
      OTHER_CHARGES_AMOUNT: this.formatMoney(lease.other_charges_amount),
      OTHER_CHARGES_LINE: otherChargesAmount > 0 ? `${this.formatMoney(otherChargesAmount)} USD autres charges` : '',
      CONTRACT_NOTE: contractNote ?? '',
      MONTHLY_SECTION: monthlySectionLines,
      RENT_BREAKDOWN: rentBreakdown,
      MONTHLY_TOTAL: this.formatMoney(totalMonthly),
      MONTHLY_TOTAL_RAW: this.formatMoney(totalMonthly),
      CURRENCY: 'USD',
      GUARANTEE_MONTHS: String(guaranteeMonths),
      GUARANTEE_TOTAL: this.formatMoney(guaranteeAmount),
      GUARANTEE_SECTION: guaranteeSection,
      GENERATED_AT: generatedAt.toISOString(),
      SIGNATURE_PLACE: lease.signature_place ?? company.default_signature_place ?? company.company_city ?? 'Kinshasa',
      SIGNATURE_DATE: signatureDate,
      LEASE_REFERENCE: this.leaseReferenceCode(lease.id),
      company_phone: company.phone ?? company.primary_phone ?? '',
      company_email: company.email ?? company.primary_email ?? '',
      company_logo_file_url: company.logo_file_url ?? company.logo_url ?? null,
      company_signature_file_url: company.signature_file_url ?? company.signature_url ?? null,
      company_stamp_file_url: company.stamp_file_url ?? company.stamp_url ?? null,
      bailleur: {
        raison_sociale: lessorName,
        sigle: company.company_acronym ?? '',
        sigle_phrase: landlordSigle ? ` (${landlordSigle})` : '',
        forme_juridique: landlordLegalForm,
        forme_juridique_phrase: landlordLegalForm ? `${landlordLegalForm} ` : '',
        rccm: company.company_rccm ?? '',
        identification_nationale: company.company_national_id ?? '',
        numero_fiscal: company.company_tax_id ?? '',
        adresse: company.company_address ?? company.address ?? '',
        adresse_complete: companyAddressParts.join(', '),
        commune: company.company_commune ?? '',
        ville: company.company_city ?? '',
        pays: company.company_country ?? '',
        representant_nom: representativeFullName,
        representant_civilite: company.legal_representative_civility ?? '',
        representant_fonction: company.legal_representative_title ?? '',
        signature_nom: representativeFullName || lessorName,
        presentation: [
          lessorName,
          company.company_legal_form ? `${company.company_legal_form}` : null,
          company.company_rccm ? `RCCM ${company.company_rccm}` : null,
          company.company_national_id ? `ID Nat ${company.company_national_id}` : null,
          (company.company_address ?? company.address) ? `adresse ${company.company_address ?? company.address}` : null,
          representativeFullName ? `representee par ${representativeFullName}` : null,
          company.legal_representative_title ? `en qualite de ${company.legal_representative_title}` : null,
        ].filter(Boolean).join(', '),
      },
      locataire: {
        type: isCompanyTenant ? 'PERSONNE_MORALE' : 'PERSONNE_PHYSIQUE',
        civilite: lease.civility ?? '',
        nom_complet: tenantFullName || lease.tenant_name,
        raison_sociale: lease.company_name ?? '',
        forme_juridique: lease.legal_form ?? '',
        rccm: lease.rccm ?? '',
        identification_nationale: lease.national_id_number ?? '',
        type_piece_identite: lease.id_document_type ?? '',
        numero_piece_identite: lease.id_number ?? '',
        adresse: lease.tenant_address ?? '',
        adresse_complete: tenantAddressParts.join(', '),
        commune: lease.tenant_commune ?? '',
        ville: lease.tenant_city ?? '',
        pays: lease.tenant_country ?? '',
        representant_nom: tenantRepresentative,
        representant_nom_complet: tenantRepresentative,
        representant_civilite: lease.legal_representative_civility ?? '',
        representant_fonction: lease.legal_representative_role ?? '',
        signature_nom: isCompanyTenant ? (lease.company_name ?? lease.tenant_name) : (tenantFullName || lease.tenant_name),
        paragraphe_identification: tenantIdentificationParagraph,
        presentation: isCompanyTenant ? companyPresentation : physicalPresentation,
      },
      bien: {
        scope: isBuildingWide ? 'BUILDING' : 'UNIT',
        nature_label: isBuildingWide ? 'Immeuble entier' : 'Unité / appartement',
        nombre_unites: String(buildingUnitCount),
        composition_label: propertyComposition,
        numero_unite: lease.unit_number ?? '',
        immeuble: lease.building_name ?? '',
        adresse: lease.building_address ?? '',
        commune: lease.building_commune ?? '',
        quartier: lease.building_neighborhood ?? '',
        ville: lease.building_city ?? '',
        nombre_chambres: String(bedroomCount),
        nombre_parkings: String(parkingCount),
        nombre_parkings_phrase: nombreParkingsPhrase,
        meuble_label: lease.is_furnished ? 'Meuble' : 'Non meuble',
        appartement_label: apartmentLabel,
        usage: usageLabel,
        adresse_complete: buildingAddressParts.join(', '),
        description_detail: isBuildingWide ? [
          `l’intégralité de l’immeuble ${lease.building_name ?? ''}`.trim(),
          propertyComposition,
        ].filter(Boolean).join(', ') : [
          `l'unite ${lease.unit_number ?? ''}`.trim(),
          lease.surface_area ? `${lease.surface_area} m2` : null,
          bedroomCount ? `${bedroomCount} chambre(s)` : null,
          String(parkingCount) !== '0'
            ? `${parkingCount} parking(s)`
            : null,
          lease.is_furnished ? 'meublee' : 'non meublee',
        ].filter(Boolean).join(', '),
      },
      bail: {
        date_debut: leaseStartDate,
        date_fin: leaseEndDate,
        duree_texte: leaseDurationText,
        preavis_mois: String(lease.notice_months ?? company.default_notice_months ?? 0),
        loyer_base: this.formatMoney(lease.monthly_rent),
        loyer_base_formate: `${this.formatMoney(lease.monthly_rent)} USD`,
        frais_entretien: this.formatMoney(lease.maintenance_fee_amount),
        frais_entretien_formate: `${this.formatMoney(lease.maintenance_fee_amount)} USD`,
        frais_syndic: this.formatMoney(lease.monthly_syndic_amount),
        frais_syndic_formate: `${this.formatMoney(lease.monthly_syndic_amount)} USD`,
        autres_charges: this.formatMoney(lease.other_charges_amount),
        autres_charges_formate: `${this.formatMoney(lease.other_charges_amount)} USD`,
        autres_charges_ligne: autresChargesLigne,
        loyer_total: this.formatMoney(totalMonthly),
        loyer_total_formate: `${this.formatMoney(totalMonthly)} USD`,
        garantie_nombre_mois: String(guaranteeMonths),
        garantie_montant: this.formatMoney(guaranteeAmount),
        garantie_montant_formate: `${this.formatMoney(guaranteeAmount)} USD`,
        garantie_base_montant: this.formatMoney(guaranteeBaseAmount),
        devise: 'USD',
        lieu_signature: lease.signature_place ?? company.default_signature_place ?? company.company_city ?? 'Kinshasa',
        date_signature: signatureDate,
        usage_label: usageLabel,
        usage_label_upper: usageLabel.toUpperCase(),
        usage_label_lower: usageLabel.toLowerCase(),
        activite_destination: activityDescription,
        destination_phrase: destinationPhrase,
        note_contrat: contractNote,
        type_contrat: lease.contract_template_code ?? company.default_contract_template_code ?? 'LEASE_RESIDENTIAL',
      },
    };
  }

  private normalizeLeaseUsageCode(value: unknown) {
    const normalized = String(value ?? '').trim().toUpperCase();
    if (normalized === 'COMMERCIAL') return 'COMMERCIAL';
    if (normalized === 'PROFESSIONAL' || normalized === 'PROFESSIONNEL') return 'PROFESSIONAL';
    if (normalized === 'MIXED' || normalized === 'MIXTE') return 'MIXED';
    return 'RESIDENTIAL';
  }

  private leaseUsageLabel(value: unknown) {
    switch (this.normalizeLeaseUsageCode(value)) {
      case 'COMMERCIAL':
        return 'Commercial';
      case 'PROFESSIONAL':
        return 'Professionnel';
      case 'MIXED':
        return 'Mixte';
      case 'RESIDENTIAL':
      default:
        return 'Résidentiel';
    }
  }

  private leaseDurationMonths(startValue?: string, endValue?: string | null) {
    if (!startValue) return 0;
    const start = new Date(startValue);
    const end = new Date(endValue ?? new Date().toISOString().slice(0, 10));
    const months = (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth();
    return Math.max(months, 0);
  }

  private formatMoney(value: unknown) {
    return Number(value ?? 0).toLocaleString('fr-FR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  private frenchNumberWord(value: number) {
    const normalized = Math.max(0, Math.floor(Number(value ?? 0)));
    const dictionary: Record<number, string> = {
      0: 'Zero',
      1: 'Un',
      2: 'Deux',
      3: 'Trois',
      4: 'Quatre',
      5: 'Cinq',
      6: 'Six',
      7: 'Sept',
      8: 'Huit',
      9: 'Neuf',
      10: 'Dix',
    };
    return dictionary[normalized] ?? String(normalized);
  }

  private formatDate(value?: string | null) {
    if (!value) return '';
    const isoDate = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
    if (isoDate) {
      return `${isoDate[3]}/${isoDate[2]}/${isoDate[1]}`;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleDateString('fr-FR', { timeZone: 'Africa/Kinshasa' });
  }

  private slugify(value: string) {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'document';
  }

  private leaseReferenceCode(id: number) {
    return `B-${String(id).padStart(6, '0')}`;
  }

  private leaseReferenceCodeFromNumber(value: unknown) {
    const numeric = Number(value);
    if (Number.isInteger(numeric) && numeric > 0) {
      return `B-${String(numeric).padStart(6, '0')}`;
    }
    return 'Bail_sans_reference';
  }

  private async nextLeaseNumber(client: PoolClient, organizationId: number) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lease-number-${organizationId}`]);
    const { rows } = await client.query(
      `SELECT GREATEST(
         COALESCE(MAX(lease_number), 0),
         COUNT(*) FILTER (WHERE lease_number IS NULL)
       ) + 1 AS value
       FROM leases
       WHERE organization_id = $1`,
      [organizationId],
    );
    return Number(rows[0]?.value ?? 1);
  }

  private async archiveLeaseInTransaction(client: PoolClient, id: number, reason?: string) {
    const organizationId = this.context.organizationId();
    const archiveReason = String(reason ?? '').trim() || 'Archivage definitif';
    const leaseResult = await client.query(
      `SELECT id
       FROM leases
       WHERE id = $1
         AND organization_id = $2
         AND deleted_at IS NOT NULL
         AND archived_at IS NULL`,
      [id, organizationId],
    );
    requireRow(leaseResult.rows[0], 'Lease');
    await client.query(
      `UPDATE leases
       SET deleted_at = NULL,
           deleted_by = NULL,
           deletion_reason = NULL,
           archived_at = NOW(),
           archived_by = $2,
           archive_reason = $3,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $4`,
      [id, this.context.userId() ?? null, archiveReason, organizationId],
    );
    await this.writeLeaseAudit(client, 'LEASE_ARCHIVED', id, { archive_reason: archiveReason });
  }

  private async leaseDeletionImpactInTransaction(client: PoolClient, id: number) {
    const organizationId = this.context.organizationId();
    const leaseResult = await client.query(
      `SELECT id, status, deleted_at, archived_at
       FROM leases
       WHERE id = $1 AND organization_id = $2`,
      [id, organizationId],
    );
    const lease = requireRow(leaseResult.rows[0], 'Lease') as Record<string, unknown>;
    const { rows } = await client.query(
      `
        WITH invoice_ids AS (
          SELECT id
          FROM invoices
          WHERE lease_id = $1
            AND organization_id = $2
            AND deleted_at IS NULL
        ),
        payment_ids AS (
          SELECT DISTINCT p.id
          FROM payments p
          LEFT JOIN payment_allocations pa
            ON pa.payment_id = p.id
           AND pa.organization_id = $2
           AND pa.deleted_at IS NULL
          WHERE p.organization_id = $2
            AND p.deleted_at IS NULL
            AND (
              p.invoice_id IN (SELECT id FROM invoice_ids)
              OR pa.invoice_id IN (SELECT id FROM invoice_ids)
            )
        )
        SELECT
          (SELECT COUNT(*)::INT FROM invoice_ids) AS invoices_count,
          (SELECT COUNT(*)::INT FROM payment_ids) AS payments_count,
          (
            SELECT COUNT(*)::INT
            FROM cash_movements cm
            WHERE cm.organization_id = $2
              AND cm.deleted_at IS NULL
              AND (
                cm.invoice_id IN (SELECT id FROM invoice_ids)
                OR cm.payment_id IN (SELECT id FROM payment_ids)
              )
          ) AS cash_movements_count,
          (
            SELECT COUNT(*)::INT
            FROM lease_guarantees g
            WHERE g.lease_id = $1
              AND g.organization_id = $2
              AND g.deleted_at IS NULL
          ) AS guarantees_count,
          (
            SELECT COUNT(*)::INT
            FROM lease_documents d
            WHERE d.lease_id = $1
              AND d.organization_id = $2
              AND d.deleted_at IS NULL
          ) AS documents_count,
          (
            SELECT COUNT(*)::INT
            FROM lease_contract_generations cg
            WHERE cg.lease_id = $1
              AND cg.organization_id = $2
              AND cg.deleted_at IS NULL
          ) AS contract_generations_count
      `,
      [id, organizationId],
    );
    const counts = rows[0] ?? {};
    const dependencies = [
      { type: 'invoices', count: Number(counts.invoices_count ?? 0) },
      { type: 'payments', count: Number(counts.payments_count ?? 0) },
      { type: 'cash_movements', count: Number(counts.cash_movements_count ?? 0) },
      { type: 'lease_guarantees', count: Number(counts.guarantees_count ?? 0) },
      { type: 'lease_documents', count: Number(counts.documents_count ?? 0) },
      { type: 'lease_contract_generations', count: Number(counts.contract_generations_count ?? 0) },
    ].filter((entry) => entry.count > 0);
    const hasFinancialHistory = dependencies.some((entry) =>
      entry.type === 'invoices'
      || entry.type === 'payments'
      || entry.type === 'cash_movements'
      || entry.type === 'lease_guarantees',
    );
    return {
      lease_id: id,
      lease_status: String(lease.status ?? ''),
      deleted_at: lease.deleted_at ?? null,
      archived_at: lease.archived_at ?? null,
      canHardDelete: dependencies.length === 0,
      hasFinancialHistory,
      dependencies,
    };
  }

  private async writeLeaseAudit(client: PoolClient, action: string, leaseId: number, metadata: Record<string, unknown>) {
    await client.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, $3, 'leases', $4, 'PATCH', $5, 200, $6)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        action,
        String(leaseId),
        `/api/leases/${leaseId}`,
        JSON.stringify(metadata),
      ],
    );
  }

  private buildLeasePdfFileName(leaseId: number, contractId: number, templateVersion: number) {
    const leaseReference = this.leaseReferenceCode(leaseId);
    const fileName = `${leaseReference}-C${contractId}-V${templateVersion}.pdf`;
    return fileName.length <= 50 ? fileName : `lease-${leaseId}-C${contractId}-V${templateVersion}.pdf`;
  }

  private async createDefaultCompanySettings() {
    const { rows } = await this.db.query(
      `INSERT INTO company_settings (
         organization_id, company_name, legal_name, company_legal_name, address, company_address, company_city, company_country,
         currency, language, timezone, invoice_footer, invoice_bottom_text,
         default_lease_duration_months, default_notice_months, default_guarantee_months,
         default_signature_place, default_lease_usage, default_contract_template_code, created_by
       )
       VALUES (
         $1, 'Demo Property ERP', 'Demo Property ERP', 'Demo Property ERP', '22 Avenue des Écuries', '22 Avenue des Écuries', 'Kinshasa', 'RDC',
         'USD', 'fr', 'Africa/Kinshasa', 'Merci pour votre confiance.', 'Facture generee par Property ERP.',
         12, 1, 3, 'Kinshasa', 'RESIDENTIAL', 'LEASE_RESIDENTIAL', $2
       )
       ON CONFLICT (organization_id) DO UPDATE SET organization_id = EXCLUDED.organization_id
       RETURNING *`,
      [this.context.organizationId(), this.context.userId() ?? 1],
    );
    return rows[0];
  }

  private async companySettingsRaw() {
    const { rows } = await this.db.query(
      `SELECT *
       FROM company_settings
       WHERE organization_id = $1 AND deleted_at IS NULL`,
      [this.context.organizationId()],
    );
    return rows[0] ?? null;
  }

  private companySettingsRow(row: Record<string, any>) {
    return {
      ...row,
      logo_file_name: row.logo_file_name ?? this.legacyFileName(row.logo_url),
      logo_file_url: row.logo_file_url ?? row.logo_url ?? (row.logo_file_name ? this.companyFileRoute('logo') : null),
      signature_file_name: row.signature_file_name ?? this.legacyFileName(row.signature_url),
      signature_file_url:
        row.signature_file_url ?? row.signature_url ?? (row.signature_file_name ? this.companyFileRoute('signature') : null),
      stamp_file_name: row.stamp_file_name ?? this.legacyFileName(row.stamp_url),
      stamp_file_url: row.stamp_file_url ?? row.stamp_url ?? (row.stamp_file_name ? this.companyFileRoute('stamp') : null),
      logo_url: row.logo_url ?? row.logo_file_url ?? null,
      signature_url: row.signature_url ?? row.signature_file_url ?? null,
      stamp_url: row.stamp_url ?? row.stamp_file_url ?? null,
      company_legal_name_resolved: row.company_legal_name ?? row.legal_name ?? row.company_name ?? '',
      company_address_resolved: row.company_address ?? row.address ?? '',
    };
  }

  private normalizeCompanyFileKind(kind: string) {
    const normalized = String(kind ?? '').trim().toLowerCase();
    if (!this.allowedCompanyFileKinds.has(normalized)) {
      throw new BadRequestException('Type de fichier invalide');
    }
    return normalized;
  }

  private companyFileRoute(kind: string) {
    return `/api/settings/company-files/${kind}`;
  }

  private companyStoragePath(kind: string, fileName: string) {
    return `company/${this.context.organizationId()}/${kind}/${this.sanitizeStorageFileName(fileName)}`;
  }

  private sanitizeStorageFileName(fileName: string) {
    const base = String(fileName ?? '').replace(/[\\/]/g, '_').trim();
    return base.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_.-]/g, '_') || 'file';
  }

  private originalFileName(fileName: string) {
    const trimmed = String(fileName ?? '').trim();
    return trimmed || 'file';
  }

  private legacyFileName(value: unknown) {
    if (!value) return null;
    const text = String(value).trim();
    if (!text) return null;
    const last = text.split('?')[0].split('/').pop()?.trim();
    return last || null;
  }

  private storageConfig() {
    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceRoleKey) {
      throw new BadRequestException('Configuration Supabase manquante');
    }
    return {
      supabaseUrl: supabaseUrl.replace(/\/$/, ''),
      serviceRoleKey,
    };
  }

  private hasStorageConfig() {
    return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
  }

  private validateCompanyFile(file: { mimetype: string; size: number }) {
    if (file.size > 5 * 1024 * 1024) {
      throw new BadRequestException('Le fichier ne peut pas depasser 5 Mo');
    }
    const mimeType = String(file.mimetype ?? '').toLowerCase();
    if (!this.allowedCompanyFileMimeTypes.has(mimeType)) {
      throw new BadRequestException('Format de fichier non autorise');
    }
  }

  private async uploadToCompanyStorage(kind: string, fileName: string, file: { mimetype: string; buffer: Buffer }) {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const storagePath = this.companyStoragePath(kind, fileName);
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.companyStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        'x-upsert': 'true',
        'content-type': file.mimetype,
      },
      body: file.buffer.buffer.slice(file.buffer.byteOffset, file.buffer.byteOffset + file.buffer.byteLength) as ArrayBuffer,
    });
    if (!response.ok) {
      const details = await response.text();
      throw new BadRequestException(details || `Impossible de televerser le fichier (${response.status})`);
    }
  }

  private async deleteFromCompanyStorage(kind: string, fileName: string) {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const storagePath = this.companyStoragePath(kind, fileName);
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.companyStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: `${serviceRoleKey}`,
      },
    });
    if (!response.ok && response.status !== 404) {
      const details = await response.text();
      throw new BadRequestException(details || `Impossible de supprimer le fichier (${response.status})`);
    }
  }

  private async downloadCompanyStorage(kind: string, fileName: string) {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const storagePath = this.companyStoragePath(kind, fileName);
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.companyStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
      },
    });
    if (!response.ok) {
      throw new BadRequestException(`Fichier introuvable (${response.status})`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      buffer,
      mimeType: response.headers.get('content-type') ?? 'application/octet-stream',
      downloadName: fileName,
    };
  }

  private leaseContractDownloadRoute(leaseId: number, contractId: number) {
    return `/api/leases/${leaseId}/contracts/${contractId}/download`;
  }

  private leaseContractStoragePath(leaseId: number, contractId: number, templateVersion: number, generatedAt: Date, fileName: string) {
    const timestamp = generatedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    return `contracts/${this.context.organizationId()}/leases/${leaseId}/contract-${contractId}-v${templateVersion}-${timestamp}-${this.sanitizeStorageFileName(fileName)}`;
  }

  private legacyLeaseContractStoragePath(leaseId: number, contractId: number, fileName: string) {
    return `leases/${this.context.organizationId()}/contracts/${leaseId}/${contractId}/${this.sanitizeStorageFileName(fileName)}`;
  }

  private async findLeaseContractStoragePathByPrefix(
    leaseId: number,
    contractId: number,
    templateVersion: number,
    fileName: string,
  ) {
    if (!this.hasStorageConfig()) return null;
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const folder = `contracts/${this.context.organizationId()}/leases/${leaseId}`;
    const response = await fetch(`${supabaseUrl}/storage/v1/object/list/${this.leaseContractStorageBucket}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        prefix: folder,
        limit: 100,
        offset: 0,
        sortBy: { column: 'name', order: 'desc' },
      }),
    });
    if (!response.ok) {
      return null;
    }
    const objects = (await response.json()) as Array<{ name?: string; updated_at?: string; created_at?: string }> | null;
    const prefix = `contract-${contractId}-v${templateVersion}-`;
    const sanitizedFileName = this.sanitizeStorageFileName(fileName);
    const candidates = (objects ?? [])
      .filter((entry) => {
        const name = String(entry?.name ?? '');
        return name.startsWith(prefix) && name.toLowerCase().endsWith('.pdf');
      })
      .sort((left, right) => {
        const leftDate = new Date(String(left.updated_at ?? left.created_at ?? '')).getTime();
        const rightDate = new Date(String(right.updated_at ?? right.created_at ?? '')).getTime();
        return rightDate - leftDate;
      });
    const exactMatch = candidates.find((entry) => String(entry.name).endsWith(`-${sanitizedFileName}`));
    const selected = exactMatch ?? candidates[0];
    return selected ? `${folder}/${String(selected.name)}` : null;
  }

  private async uploadLeaseContractDocxToStorage(storagePath: string, buffer: Buffer) {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.leaseContractStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
      body: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
    });
    if (!response.ok) {
      const details = await response.text();
      throw new BadRequestException(details || `Impossible de televerser le contrat Word (${response.status})`);
    }
  }

  private async uploadLeaseContractPdfToStorage(storagePath: string, buffer: Buffer) {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.leaseContractStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        'content-type': LEASE_PDF_MIME_TYPE,
      },
      body: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
    });
    if (!response.ok) {
      const details = await response.text();
      throw new BadRequestException({
        code: 'PDF_STORAGE_UPLOAD_FAILED',
        message: details || `Impossible de televerser le contrat PDF (${response.status})`,
      });
    }
  }

  private async deleteUploadedLeaseContractStorage(storagePath: string) {
    if (!this.hasStorageConfig()) return;
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.leaseContractStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
      },
    });
    if (!response.ok && response.status !== 404) {
      const details = await response.text();
      throw new BadRequestException({
        code: 'PDF_STORAGE_ORPHAN_CLEANUP_FAILED',
        message: details || `Impossible de supprimer le contrat PDF orphelin (${response.status})`,
      });
    }
  }

  private async downloadLeaseContractStorage(storagePath: string, fileName: string, fallbackMimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const { supabaseUrl, serviceRoleKey } = this.storageConfig();
    const response = await fetch(`${supabaseUrl}/storage/v1/object/${this.leaseContractStorageBucket}/${this.encodeStoragePath(storagePath)}`, {
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
      },
    });
    if (!response.ok) {
      throw new BadRequestException(`Contrat Word introuvable (${response.status})`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      buffer,
      mimeType: response.headers.get('content-type') ?? fallbackMimeType,
      downloadName: fileName,
    };
  }

  private async persistLeaseContractDocx(
    leaseId: number,
    contractId: number,
    templateVersion: number,
    generatedAt: Date,
    fileName: string,
    buffer: Buffer,
  ) {
    const storagePath = this.leaseContractStoragePath(leaseId, contractId, templateVersion, generatedAt, fileName);
    if (!this.hasStorageConfig()) {
      return {
        fileName,
        storagePath,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileUrl: `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${buffer.toString('base64')}`,
      };
    }
    await this.uploadLeaseContractDocxToStorage(storagePath, buffer);
    return {
      fileName,
      storagePath,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileUrl: this.leaseContractDownloadRoute(leaseId, contractId),
    };
  }

  private async persistLeaseContractPdf(
    leaseId: number,
    contractId: number,
    templateVersion: number,
    generatedAt: Date,
    fileName: string,
    buffer: Buffer,
  ) {
    const storagePath = this.leaseContractStoragePath(leaseId, contractId, templateVersion, generatedAt, fileName);
    if (!this.hasStorageConfig()) {
      return {
        fileName,
        storagePath,
        mimeType: LEASE_PDF_MIME_TYPE,
        fileUrl: `data:${LEASE_PDF_MIME_TYPE};base64,${buffer.toString('base64')}`,
      };
    }
    await this.uploadLeaseContractPdfToStorage(storagePath, buffer);
    return {
      fileName,
      storagePath,
      mimeType: LEASE_PDF_MIME_TYPE,
      fileUrl: this.leaseContractDownloadRoute(leaseId, contractId),
    };
  }

  private dataUrlFile(fileUrl: string, fileName: string) {
    const match = fileUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      throw new BadRequestException('Document invalide');
    }
    return {
      buffer: Buffer.from(match[2], 'base64'),
      mimeType: match[1],
      downloadName: fileName,
    };
  }

  private encodeStoragePath(path: string) {
    return path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  }

  private async auditRead(action: string, resource: string, resourceId: string) {
    await this.db.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, $3, $4, $5, 'GET', $6, 200, $7)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        action,
        resource,
        resourceId,
        `/api/${resource}/${resourceId}`,
        JSON.stringify({ reserved: true }),
      ],
    );
  }

  private async createCashMovementInTransaction(client: PoolClient, body: Record<string, unknown>) {
    const session = await this.openSession(client);
    const type = String(body.type ?? 'OUT');
    const category = String(body.category ?? (type === 'IN' ? 'OTHER_INCOME' : 'OTHER_EXPENSE'));
    const pieceNumber = body.piece_number ?? await this.nextCashPieceNumber(client, type);
    const currency = String(body.currency ?? 'USD').toUpperCase();
    const exchangeRateUsed = Number(body.exchange_rate_used ?? 0) || null;
    const amount = Number(body.amount ?? 0);
    const equivalentUsd = Number(body.equivalent_usd ?? (currency === 'CDF' && exchangeRateUsed ? amount / exchangeRateUsed : amount));
    const supportsPieceNumber = await this.columnExists('cash_movements', 'piece_number');
    const supportsStockPurchaseId = await this.columnExists('cash_movements', 'stock_purchase_id');
    const supportsCurrencyFields = await this.columnExists('cash_movements', 'currency')
      || await this.columnExists('cash_movements', 'exchange_rate_used')
      || await this.columnExists('cash_movements', 'exchange_rate_date')
      || await this.columnExists('cash_movements', 'equivalent_usd');
    const insertColumns = [
      'cash_session_id',
      'type',
      'label',
      'category',
      'amount',
      'movement_date',
      'payment_id',
      'invoice_id',
      'tenant_id',
      'employee_id',
      'supplier',
      'description',
      'reference',
      'attachment_file_name',
      'attachment_file_url',
      'created_by',
      'organization_id',
    ];
    if (supportsPieceNumber) {
      insertColumns.splice(1, 0, 'piece_number');
    }
    if (supportsStockPurchaseId) {
      insertColumns.splice(insertColumns.indexOf('created_by'), 0, 'stock_purchase_id');
    }
    const insertValues: unknown[] = [
      session.id,
      type,
      String(body.label ?? body.description ?? body.category ?? 'Mouvement de caisse'),
      category,
      Number(body.amount ?? 0),
      body.movement_date ?? new Date().toISOString().slice(0, 10),
      body.payment_id ?? null,
      body.invoice_id ?? null,
      body.tenant_id ?? null,
      body.employee_id ?? null,
      body.supplier ?? null,
      body.description ?? null,
      body.reference ?? null,
      body.attachment_file_name ?? null,
      body.attachment_file_url ?? null,
      this.context.userId() ?? body.created_by ?? 1,
      this.context.organizationId(),
    ];
    if (supportsPieceNumber) {
      insertValues.splice(1, 0, pieceNumber);
    }
    if (supportsStockPurchaseId) {
      insertValues.splice(insertValues.length - 2, 0, body.stock_purchase_id ?? null);
    }
    if ((body.treasury_transfer_id ?? null) !== null && await this.columnExists('cash_movements', 'treasury_transfer_id')) {
      insertColumns.push('treasury_transfer_id');
      insertValues.push(Number(body.treasury_transfer_id ?? 0) || null);
    }
    const placeholders = insertValues.map((_, index) => `$${index + 1}`);
    const { rows } = await client.query(
      `INSERT INTO cash_movements
       (${insertColumns.join(', ')})
       VALUES (${placeholders.join(', ')})
       RETURNING *`,
      insertValues,
    );
    if (supportsCurrencyFields) {
      const updateSets: string[] = [];
      const updateValues: unknown[] = [rows[0].id];
      if (await this.columnExists('cash_movements', 'currency')) {
        updateValues.push(currency);
        updateSets.push(`currency = $${updateValues.length}`);
      }
      if (await this.columnExists('cash_movements', 'exchange_rate_used')) {
        updateValues.push(exchangeRateUsed);
        updateSets.push(`exchange_rate_used = $${updateValues.length}`);
      }
      if (await this.columnExists('cash_movements', 'exchange_rate_date')) {
        updateValues.push(body.exchange_rate_date ?? null);
        updateSets.push(`exchange_rate_date = $${updateValues.length}`);
      }
      if (await this.columnExists('cash_movements', 'equivalent_usd')) {
        updateValues.push(equivalentUsd);
        updateSets.push(`equivalent_usd = $${updateValues.length}`);
      }
      if (updateSets.length > 0) {
        updateValues.push(this.context.organizationId());
        await client.query(
          `UPDATE cash_movements
           SET ${updateSets.join(', ')}
           WHERE id = $1 AND organization_id = $${updateValues.length}`,
          updateValues,
        );
      }
    }
    const refreshed = await client.query(
      `SELECT *
       FROM cash_movements
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [rows[0].id, this.context.organizationId()],
    );
    return refreshed.rows[0] ?? rows[0];
  }

  private async createGuaranteeCashMovementInTransaction(client: PoolClient, body: Record<string, unknown>) {
    const currency = String(body.currency ?? 'USD').toUpperCase();
    const exchangeRateUsed = Number(body.exchange_rate_used ?? 0) || null;
    const amount = Number(body.amount ?? 0);
    const equivalentUsd = Number(body.equivalent_usd ?? (currency === 'CDF' && exchangeRateUsed ? amount / exchangeRateUsed : amount));
    const { rows } = await client.query(
      `INSERT INTO guarantee_cash_movements
       (organization_id, movement_type, type, amount, currency, exchange_rate_used, exchange_rate_date, equivalent_usd,
        movement_date, lease_id, lease_guarantee_id, payment_id, tenant_id, reference, reason, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING *`,
      [
        this.context.organizationId(),
        String(body.movement_type ?? 'GARANTY_EXPENSE'),
        String(body.type ?? 'OUT'),
        amount,
        currency,
        exchangeRateUsed,
        body.exchange_rate_date ?? null,
        Number.isFinite(equivalentUsd) ? Number(equivalentUsd.toFixed(2)) : amount,
        body.movement_date ?? new Date().toISOString().slice(0, 10),
        body.lease_id ?? null,
        body.lease_guarantee_id ?? null,
        body.payment_id ?? null,
        body.tenant_id ?? null,
        body.reference ?? null,
        body.reason ?? null,
        body.notes ?? null,
        this.context.userId() ?? 1,
      ],
    );
    return rows[0];
  }

  private guaranteeCashWhere(filters: Record<string, unknown> = {}) {
    const values: unknown[] = [this.context.organizationId()];
    const clauses = ['gcm.organization_id = $1', 'gcm.deleted_at IS NULL'];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      clauses.push(sql.replace('?', `$${values.length}`));
    };
    if (filters.date_from) add('gcm.movement_date >= ?::DATE', String(filters.date_from));
    if (filters.date_to) add('gcm.movement_date <= ?::DATE', String(filters.date_to));
    if (filters.currency) add('gcm.currency = ?', String(filters.currency).toUpperCase());
    if (filters.type) add('gcm.movement_type = ?', String(filters.type).toUpperCase());
    if (filters.lease_id) add('gcm.lease_id = ?::INT', Number(filters.lease_id));
    if (filters.tenant_id) add('gcm.tenant_id = ?::INT', Number(filters.tenant_id));
    if (filters.user_id) add('gcm.created_by = ?::INT', Number(filters.user_id));
    if (filters.payment_id) add('gcm.payment_id = ?::INT', Number(filters.payment_id));
    return { where: `WHERE ${clauses.join(' AND ')}`, values };
  }

  private async ensureGuaranteeCashSchema() {
    if (!(await this.tableExists('guarantee_cash_movements')) || !(await this.columnExists('payments', 'guarantee_cash_movement_id'))) {
      throw new BadRequestException('La caisse des garanties locatives n est pas encore configuree.');
    }
  }

  private syndicCashWhere(filters: Record<string, unknown> = {}) {
    const values: unknown[] = [this.context.organizationId()];
    const clauses = ['scm.organization_id = $1', 'scm.deleted_at IS NULL'];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      clauses.push(sql.replace('?', `$${values.length}`));
    };
    if (filters.date_from) add('scm.movement_date >= ?::DATE', String(filters.date_from));
    if (filters.date_to) add('scm.movement_date <= ?::DATE', String(filters.date_to));
    if (filters.currency) add('scm.currency = ?', String(filters.currency).toUpperCase());
    if (filters.payment_method) add('scm.payment_method = ?', String(filters.payment_method).toUpperCase());
    if (filters.treasury_location) add('scm.treasury_location = ?', String(filters.treasury_location).toUpperCase());
    if (filters.payment_id) add('scm.payment_id = ?::INT', Number(filters.payment_id));
    if (filters.invoice_id) add('scm.invoice_id = ?::INT', Number(filters.invoice_id));
    if (filters.tenant_id) add('scm.tenant_id = ?::INT', Number(filters.tenant_id));
    return { where: `WHERE ${clauses.join(' AND ')}`, values };
  }

  private async ensureSyndicCashSchema(client?: PoolClient) {
    const query = `SELECT 1
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = 'syndic_cash_movements'
       LIMIT 1`;
    const result = client
      ? await client.query(query)
      : await this.db.query(query);
    const { rows } = result;
    if (!rows[0]) {
      throw new BadRequestException('La caisse syndic n est pas encore configuree.');
    }
  }

  private async auditGuaranteeCash(client: PoolClient, action: string, movementId: number, metadata: Record<string, unknown>) {
    await client.query(
      `INSERT INTO audit_logs (organization_id, user_id, action, resource, resource_id, method, path, status_code, metadata)
       VALUES ($1, $2, $3, 'guarantee_cash', $4, 'POST', $5, 201, $6::JSONB)`,
      [
        this.context.organizationId(),
        this.context.userId() ?? null,
        action,
        String(movementId),
        `/api/guarantee-cash/movements/${movementId}`,
        JSON.stringify(metadata),
      ],
    );
  }

  private async nextCashPieceNumber(client: PoolClient, type: string) {
    const prefix = type === 'IN' ? 'E' : 'D';
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(NULLIF(SUBSTRING(piece_number FROM '([0-9]+)$'), '')::INT), 0) + 1 AS value
       FROM cash_movements
       WHERE organization_id = $1 AND deleted_at IS NULL AND piece_number LIKE $2`,
      [this.context.organizationId(), `${prefix}-%`],
    );
    return `${prefix}-${String(rows[0]?.value ?? 1).padStart(4, '0')}`;
  }

  private async insertInTransaction(client: PoolClient, table: string, body: Record<string, unknown>, allowed: string[]) {
    const payload: Record<string, unknown> = { ...body, organization_id: this.context.organizationId() };
    const keys = [...allowed, 'organization_id'].filter((key, index, arr) => arr.indexOf(key) === index && payload[key] !== undefined);
    if (!keys.length) throw new BadRequestException('No data provided');
    const values = keys.map((key) => payload[key]);
    const placeholders = keys.map((_, index) => `$${index + 1}`);
    const { rows } = await client.query(
      `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
      values,
    );
    return rows[0];
  }

  private async nextEmployeeNumber(client: PoolClient) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`employee-number-${this.context.organizationId()}`]);
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(employee_number, '[^0-9]', '', 'g'), '')::INT), 0) + 1 AS value
       FROM employees
       WHERE organization_id = $1`,
      [this.context.organizationId()],
    );
    return `EMP-${String(rows[0]?.value ?? 1).padStart(6, '0')}`;
  }

  private normalizeOptionalPositiveInt(value: unknown) {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new BadRequestException('Identifiant de référentiel RH invalide.');
    }
    return parsed;
  }

  private async resolveHrCatalogName(
    client: Pick<DatabaseService, 'query'> | PoolClient,
    table: 'hr_services' | 'hr_positions',
    id: number | null,
    fallbackValue: unknown,
  ) {
    if (id) {
      const { rows } = await (client as any).query(
        `SELECT name
         FROM ${table}
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [id, this.context.organizationId()],
      );
      if (!rows[0]?.name) {
        throw new BadRequestException(table === 'hr_services' ? 'Service introuvable.' : 'Fonction introuvable.');
      }
      return String(rows[0].name);
    }
    const fallback = String(fallbackValue ?? '').trim();
    return fallback || null;
  }

  private normalizeHrCatalogPayload(body: Record<string, unknown>) {
    const name = String(body.name ?? '').trim();
    if (!name) {
      throw new BadRequestException('Le nom est obligatoire.');
    }
    const status = String(body.status ?? 'ACTIVE').trim().toUpperCase() || 'ACTIVE';
    if (!['ACTIVE', 'INACTIVE'].includes(status)) {
      throw new BadRequestException('Statut RH invalide.');
    }
    const code = String(body.code ?? '').trim().toUpperCase();
    return {
      code: code || null,
      name,
      description: String(body.description ?? '').trim() || null,
      status,
    };
  }

  private normalizeInitialEmployeeContractPayload(body: Record<string, unknown>, values: {
    contractType: unknown;
    startDate: unknown;
    endDate: unknown;
    salaryAmount: unknown;
    currency: unknown;
    jobTitle: unknown;
    department: unknown;
    observations: unknown;
    status: unknown;
  }) {
    const contractType = String(values.contractType ?? '').trim();
    if (!contractType) {
      throw new BadRequestException('Type de contrat requis.');
    }
    const startDate = this.normalizeHrDate(values.startDate, 'date de début du contrat', true);
    const endDate = this.normalizeHrDate(values.endDate, 'date de fin du contrat');
    if (contractType.toUpperCase() === 'CDD' && !endDate) {
      throw new BadRequestException('Date de fin obligatoire pour un CDD.');
    }
    if (endDate && startDate && endDate <= startDate) {
      throw new BadRequestException('La date de fin du contrat doit être postérieure à la date de début.');
    }
    const salaryAmount = Number(values.salaryAmount ?? 0);
    if (!Number.isFinite(salaryAmount) || salaryAmount < 0) {
      throw new BadRequestException('Salaire de contrat invalide.');
    }
    const currency = String(values.currency ?? 'USD').trim().toUpperCase();
    if (salaryAmount > 0 && !currency) {
      throw new BadRequestException('Devise obligatoire pour le contrat.');
    }
    const status = String(values.status ?? 'ACTIVE').trim().toUpperCase() || 'ACTIVE';
    if (!['ACTIVE', 'DRAFT', 'PENDING', 'FUTURE', 'TERMINATED'].includes(status)) {
      throw new BadRequestException('Statut de contrat invalide.');
    }
    return {
      contract_type: contractType,
      start_date: startDate,
      end_date: contractType.toUpperCase() === 'CDI' ? null : endDate,
      salary_amount: salaryAmount,
      currency: currency || 'USD',
      job_title: String(values.jobTitle ?? '').trim() || null,
      department: String(values.department ?? '').trim() || null,
      observations: String(values.observations ?? '').trim() || null,
      status,
    };
  }

  private normalizeHrDate(value: unknown, fieldName: string, required = false) {
    if (value === undefined || value === null || value === '') {
      if (required) throw new BadRequestException(`Date requise pour ${fieldName}.`);
      return null;
    }
    const raw = String(value).trim();
    if (!raw) {
      if (required) throw new BadRequestException(`Date requise pour ${fieldName}.`);
      return null;
    }
    const isoDate = /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0];
    if (isoDate) return isoDate;
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Date invalide pour ${fieldName}.`);
    }
    return parsed.toISOString().slice(0, 10);
  }

  private normalizeCashExpenseCategoryPayload(body: Record<string, unknown>) {
    const name = String(body.name ?? '').trim();
    if (!name) {
      throw new BadRequestException('Le nom de la catégorie est obligatoire.');
    }
    const status = String(body.status ?? 'ACTIVE').trim().toUpperCase() || 'ACTIVE';
    if (!['ACTIVE', 'INACTIVE'].includes(status)) {
      throw new BadRequestException('Statut de catégorie de dépense invalide.');
    }
    return {
      code: this.buildCashExpenseCategoryCode(body.code, name),
      name,
      description: String(body.description ?? '').trim() || null,
      status,
    };
  }

  private buildCashExpenseCategoryCode(value: unknown, fallbackName: string) {
    const raw = String(value ?? '').trim() || fallbackName;
    const normalized = raw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40);
    if (!normalized) {
      throw new BadRequestException('Code de catégorie de dépense invalide.');
    }
    return normalized;
  }

  private handleCashExpenseCategorySchemaError(error: any) {
    if (error?.code === '42P01' || error?.code === '42703') {
      throw new ServiceUnavailableException(
        'Le référentiel des catégories de dépense n’est pas disponible. Appliquez la migration 20260717_cash_expense_categories.sql.',
      );
    }
  }

  private async findCashExpenseCategoryForTrash(code: string) {
    const normalizedCode = String(code ?? '').trim().toUpperCase();
    const supportsIsActive = await this.columnExists('cash_expense_categories', 'is_active');
    const supportsStatus = await this.columnExists('cash_expense_categories', 'status');
    const activeExpression = supportsIsActive
      ? 'COALESCE(is_active, TRUE) = TRUE'
      : supportsStatus
        ? `COALESCE(UPPER(status), 'ACTIVE') = 'ACTIVE'`
        : 'TRUE';
    const selectedColumns = [
      'id',
      'code',
      supportsIsActive
        ? 'COALESCE(is_active, TRUE) AS is_active'
        : supportsStatus
          ? `CASE WHEN COALESCE(UPPER(status), 'ACTIVE') = 'ACTIVE' THEN TRUE ELSE FALSE END AS is_active`
          : 'TRUE AS is_active',
    ].join(', ');
    const { rows } = await this.db.query(
      `SELECT ${selectedColumns}
       FROM cash_expense_categories
       WHERE organization_id = $1
         AND deleted_at IS NULL
         AND UPPER(TRIM(code)) = $2
         AND ${activeExpression}
       LIMIT 1`,
      [this.context.organizationId(), normalizedCode],
    );
    return {
      matchedCategory: rows[0] ?? null,
      normalizedCode,
      exists: Boolean(rows[0]),
    };
  }

  private async createHrCatalogRow(table: 'hr_services' | 'hr_positions', body: Record<string, unknown>) {
    const payload = this.normalizeHrCatalogPayload(body);
    try {
      return await this.db.transaction(async (client) => {
        payload.code = await this.nextHrCatalogCode(client, table);
        return this.insertInTransaction(client, table, payload, ['code', 'name', 'description', 'status']);
      });
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException('Cette valeur existe déjà dans le référentiel RH.');
      }
      throw error;
    }
  }

  private async updateHrCatalogRow(table: 'hr_services' | 'hr_positions', id: number, body: Record<string, unknown>) {
    const payload = this.normalizeHrCatalogPayload(body);
    delete (payload as Record<string, unknown>).code;
    try {
      return await this.updateById(table, id, payload, ['name', 'description', 'status']);
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new ConflictException('Cette valeur existe déjà dans le référentiel RH.');
      }
      throw error;
    }
  }

  private async deactivateHrCatalogRow(table: 'hr_services' | 'hr_positions', id: number) {
    const { rows } = await this.db.query(
      `UPDATE ${table}
       SET status = 'INACTIVE',
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      [id, this.context.organizationId()],
    );
    return requireRow(rows[0], table);
  }

  private async nextEmployeeContractNumber(client: PoolClient) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`employee-contract-${this.context.organizationId()}`]);
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(contract_number, '[^0-9]', '', 'g'), '')::INT), 0) + 1 AS value
       FROM employee_contracts
       WHERE organization_id = $1`,
      [this.context.organizationId()],
    );
    return `CTR-${String(rows[0]?.value ?? 1).padStart(6, '0')}`;
  }

  private async nextHrCatalogCode(client: PoolClient, table: 'hr_services' | 'hr_positions') {
    const prefix = table === 'hr_services' ? 'SRV' : 'FCT';
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${table}-code-${this.context.organizationId()}`]);
    const { rows } = await client.query(
      `SELECT COALESCE(MAX(NULLIF(SUBSTRING(code FROM '([0-9]+)$'), '')::INT), 0) + 1 AS value
       FROM ${table}
       WHERE organization_id = $1
         AND code LIKE $2`,
      [this.context.organizationId(), `${prefix}-%`],
    );
    return `${prefix}-${String(rows[0]?.value ?? 1).padStart(4, '0')}`;
  }
}
