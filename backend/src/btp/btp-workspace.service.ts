import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { RequestContext } from "../auth/request-context";
import { DatabaseService } from "../database/database.service";
import {
  BtpPurchaseItemDto,
  CreateBtpPurchaseRequestDto,
  ReceiveBtpPurchaseDto,
  TransitionBtpPurchaseDto,
  UpdateBtpBudgetLineDto,
  UpdateBtpDqeLineDto,
  UpdateBtpPurchaseRequestDto,
  UpdateBtpScheduleTaskDto,
  UpdateBtpSiteLogDto,
  UpsertBtpSupplierDto,
} from "./btp-workspace.dto";

const day = (v: unknown) => (v ? String(v).slice(0, 10) : null);

@Injectable()
export class BtpWorkspaceService {
  constructor(
    private readonly db: DatabaseService,
    private readonly context: RequestContext,
  ) {}
  private org() {
    return this.context.organizationId();
  }
  private user() {
    return this.context.userId();
  }

  private async project(projectId: number) {
    const r = await this.db.query(
      `SELECT * FROM btp_projects WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`,
      [projectId, this.org()],
    );
    if (!r.rows[0]) throw new NotFoundException("Chantier introuvable.");
    return r.rows[0];
  }
  private async assertPhase(projectId: number, phaseId?: number | null) {
    if (!phaseId) return;
    const r = await this.db.query(
      `SELECT id FROM btp_phases WHERE id=$1 AND project_id=$2 AND organization_id=$3 AND deleted_at IS NULL`,
      [phaseId, projectId, this.org()],
    );
    if (!r.rows[0]) throw new BadRequestException("La phase ne correspond pas à ce chantier.");
  }

  /* ───────────── Vue d'ensemble d'un chantier ───────────── */
  async overview(projectId: number) {
    const project = await this.project(projectId);
    const org = this.org();
    const cur = project.currency;
    const [budget, spent, committed, dqe, tasks, phases, stock, logs, purchases] = await Promise.all([
      this.db.query(`SELECT COALESCE(SUM(planned_amount),0)::FLOAT AS total, COUNT(*)::INT AS lines FROM btp_budget_lines WHERE organization_id=$1 AND project_id=$2 AND currency=$3 AND deleted_at IS NULL`, [org, projectId, cur]),
      this.db.query(`SELECT COALESCE(SUM(amount) FILTER (WHERE status IN ('APPROVED','PAID')),0)::FLOAT AS approved, COALESCE(SUM(amount) FILTER (WHERE status='DRAFT'),0)::FLOAT AS draft, COUNT(*) FILTER (WHERE status='DRAFT')::INT AS pending FROM btp_expenses WHERE organization_id=$1 AND project_id=$2 AND currency=$3 AND deleted_at IS NULL`, [org, projectId, cur]),
      this.db.query(`SELECT COALESCE(SUM(amount) FILTER (WHERE status IN ('APPROVED','ORDERED','PARTIAL','RECEIVED')),0)::FLOAT AS committed, COUNT(*) FILTER (WHERE status IN ('PENDING'))::INT AS to_approve, COUNT(*) FILTER (WHERE status IN ('ORDERED','PARTIAL'))::INT AS to_receive FROM btp_purchases WHERE organization_id=$1 AND project_id=$2 AND currency=$3 AND deleted_at IS NULL`, [org, projectId, cur]),
      this.db.query(`SELECT COALESCE(SUM(quantity*unit_price),0)::FLOAT AS total, COUNT(*)::INT AS lines FROM btp_dqe_lines WHERE organization_id=$1 AND project_id=$2 AND currency=$3 AND deleted_at IS NULL`, [org, projectId, cur]),
      this.db.query(`SELECT COUNT(*)::INT AS total,
          COUNT(*) FILTER (WHERE status='COMPLETED')::INT AS completed,
          COUNT(*) FILTER (WHERE status='IN_PROGRESS')::INT AS in_progress,
          COUNT(*) FILTER (WHERE status='BLOCKED')::INT AS blocked,
          COUNT(*) FILTER (WHERE status<>'COMPLETED' AND end_date < CURRENT_DATE)::INT AS late,
          COALESCE(SUM(GREATEST(end_date-start_date+1,1)*progress_percent)/NULLIF(SUM(GREATEST(end_date-start_date+1,1)),0),0)::FLOAT AS progress,
          COALESCE(SUM(GREATEST(end_date-start_date+1,1)*LEAST(GREATEST((CURRENT_DATE-start_date+1)::NUMERIC/NULLIF(end_date-start_date+1,0),0),1)*100)/NULLIF(SUM(GREATEST(end_date-start_date+1,1)),0),0)::FLOAT AS expected,
          MIN(start_date) AS first_start, MAX(end_date) AS last_end
        FROM btp_schedule_tasks WHERE organization_id=$1 AND project_id=$2 AND deleted_at IS NULL`, [org, projectId]),
      this.db.query(`SELECT ph.id,ph.phase_ref,ph.name,ph.status,ph.progress_percent::FLOAT AS progress_percent,ph.planned_budget::FLOAT AS planned_budget,ph.start_date,ph.planned_end_date,
          COALESCE((SELECT SUM(e.amount) FROM btp_expenses e WHERE e.organization_id=ph.organization_id AND e.phase_id=ph.id AND e.deleted_at IS NULL AND e.status IN ('APPROVED','PAID') AND e.currency=$3),0)::FLOAT AS spent,
          (SELECT COUNT(*) FROM btp_schedule_tasks t WHERE t.organization_id=ph.organization_id AND t.phase_id=ph.id AND t.deleted_at IS NULL)::INT AS task_count
        FROM btp_phases ph WHERE ph.organization_id=$1 AND ph.project_id=$2 AND ph.deleted_at IS NULL ORDER BY ph.sort_order,ph.name`, [org, projectId, cur]),
      this.db.query(`SELECT COUNT(*)::INT AS materials FROM (SELECT 1 FROM btp_stock_movements WHERE organization_id=$1 AND project_id=$2 AND deleted_at IS NULL GROUP BY LOWER(TRIM(material_name)),LOWER(TRIM(unit)) HAVING SUM(CASE WHEN movement_type IN ('IN','RETURN') THEN quantity ELSE -quantity END) > 0) s`, [org, projectId]),
      this.db.query(`SELECT COUNT(*) FILTER (WHERE log_type='INCIDENT' AND status IN ('OPEN','IN_PROGRESS'))::INT AS open_incidents, COUNT(*)::INT AS total FROM btp_site_logs WHERE organization_id=$1 AND project_id=$2 AND deleted_at IS NULL`, [org, projectId]),
      this.db.query(`SELECT COUNT(*)::INT AS total FROM btp_purchases WHERE organization_id=$1 AND project_id=$2 AND deleted_at IS NULL`, [org, projectId]),
    ]);
    const t = tasks.rows[0];
    const spentApproved = Number(spent.rows[0].approved);
    return {
      project,
      currency: cur,
      budget: { total: budget.rows[0].total, lines: budget.rows[0].lines, planned_project_budget: Number(project.planned_budget) },
      spent: { approved: spentApproved, draft: spent.rows[0].draft, pending_expenses: spent.rows[0].pending },
      committed: committed.rows[0],
      dqe: dqe.rows[0],
      schedule: { ...t, first_start: day(t.first_start), last_end: day(t.last_end), delay_points: Math.round((t.expected - t.progress) * 10) / 10 },
      phases: phases.rows,
      stock: stock.rows[0],
      logs: logs.rows[0],
      purchases: purchases.rows[0],
    };
  }

  /* ───────────── Recalcul de l'avancement depuis le planning ───────────── */
  private async recomputeProgress(projectId: number) {
    const org = this.org();
    await this.db.query(
      `UPDATE btp_phases ph SET progress_percent=ROUND(x.p::NUMERIC,2), updated_at=NOW()
       FROM (SELECT phase_id, SUM(GREATEST(end_date-start_date+1,1)*progress_percent)/SUM(GREATEST(end_date-start_date+1,1)) AS p
             FROM btp_schedule_tasks WHERE organization_id=$1 AND project_id=$2 AND phase_id IS NOT NULL AND deleted_at IS NULL GROUP BY phase_id) x
       WHERE ph.id=x.phase_id AND ph.organization_id=$1`,
      [org, projectId],
    );
    await this.db.query(
      `UPDATE btp_projects p SET progress_percent=ROUND(x.p::NUMERIC,2), updated_at=NOW()
       FROM (SELECT SUM(GREATEST(end_date-start_date+1,1)*progress_percent)/SUM(GREATEST(end_date-start_date+1,1)) AS p
             FROM btp_schedule_tasks WHERE organization_id=$1 AND project_id=$2 AND deleted_at IS NULL) x
       WHERE p.id=$2 AND p.organization_id=$1 AND x.p IS NOT NULL`,
      [org, projectId],
    );
  }

  /* ───────────── DQE ───────────── */
  async updateDqe(id: number, dto: UpdateBtpDqeLineDto) {
    const f = await this.db.query(`SELECT * FROM btp_dqe_lines WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, this.org()]);
    const cur = f.rows[0];
    if (!cur) throw new NotFoundException("Ligne DQE introuvable.");
    const next = { ...cur, ...dto };
    await this.assertPhase(Number(cur.project_id), next.phase_id);
    const r = await this.db.query(
      `UPDATE btp_dqe_lines SET phase_id=$3,item_code=$4,designation=$5,unit=$6,quantity=$7,unit_price=$8,updated_at=NOW() WHERE id=$1 AND organization_id=$2 RETURNING *`,
      [id, this.org(), next.phase_id ?? null, next.item_code, next.designation, next.unit, next.quantity, next.unit_price],
    );
    return r.rows[0];
  }
  async deleteDqe(id: number) {
    const r = await this.db.query(`DELETE FROM btp_dqe_lines WHERE id=$1 AND organization_id=$2 RETURNING id`, [id, this.org()]);
    if (!r.rows[0]) throw new NotFoundException("Ligne DQE introuvable.");
    return { deleted: true };
  }

  /* ───────────── Planning ───────────── */
  private async assertPredecessor(taskId: number | null, projectId: number, predecessorId: number | null | undefined, start: string) {
    if (!predecessorId) return;
    if (taskId && Number(predecessorId) === taskId) throw new BadRequestException("Une tâche ne peut pas dépendre d'elle-même.");
    const pred = await this.db.query(`SELECT id,end_date,predecessor_id,task_code FROM btp_schedule_tasks WHERE id=$1 AND organization_id=$2 AND project_id=$3 AND deleted_at IS NULL`, [predecessorId, this.org(), projectId]);
    if (!pred.rows[0]) throw new BadRequestException("Tâche précédente invalide.");
    if (taskId) {
      let walk: number | null = Number(pred.rows[0].predecessor_id) || null;
      let guard = 0;
      while (walk && guard++ < 500) {
        if (walk === taskId) throw new BadRequestException("Dépendance circulaire entre les tâches.");
        const n = await this.db.query(`SELECT predecessor_id FROM btp_schedule_tasks WHERE id=$1 AND organization_id=$2`, [walk, this.org()]);
        walk = Number(n.rows[0]?.predecessor_id) || null;
      }
    }
    if (day(start)! < day(pred.rows[0].end_date)!)
      throw new BadRequestException(`La tâche ne peut pas commencer avant la fin de ${pred.rows[0].task_code} (${day(pred.rows[0].end_date)}).`);
  }
  async afterTaskCreate(projectId: number) {
    await this.recomputeProgress(projectId);
  }
  async validateNewTask(projectId: number, predecessorId: number | undefined, start: string) {
    await this.assertPredecessor(null, projectId, predecessorId, start);
  }
  async updateTask(id: number, dto: UpdateBtpScheduleTaskDto) {
    const f = await this.db.query(`SELECT * FROM btp_schedule_tasks WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, this.org()]);
    const cur = f.rows[0];
    if (!cur) throw new NotFoundException("Tâche introuvable.");
    const next: any = { ...cur, ...dto };
    next.start_date = day(next.start_date);
    next.end_date = day(next.end_date);
    if (next.end_date < next.start_date) throw new BadRequestException("La date de fin doit être postérieure au début.");
    await this.assertPhase(Number(cur.project_id), next.phase_id);
    await this.assertPredecessor(id, Number(cur.project_id), next.predecessor_id, next.start_date);
    if (dto.status === "COMPLETED" && dto.progress_percent === undefined) next.progress_percent = 100;
    if (next.status === "COMPLETED") next.progress_percent = 100;
    // Décaler les tâches qui dépendent de celle-ci n'est pas automatique : on signale simplement l'incohérence.
    const dependents = await this.db.query(`SELECT task_code FROM btp_schedule_tasks WHERE predecessor_id=$1 AND organization_id=$2 AND deleted_at IS NULL AND start_date < $3`, [id, this.org(), next.end_date]);
    const r = await this.db.query(
      `UPDATE btp_schedule_tasks SET phase_id=$3,task_code=$4,title=$5,assignee=$6,start_date=$7,end_date=$8,status=$9,progress_percent=$10,predecessor_id=$11,updated_at=NOW() WHERE id=$1 AND organization_id=$2 RETURNING *`,
      [id, this.org(), next.phase_id ?? null, next.task_code, next.title, next.assignee ?? null, next.start_date, next.end_date, next.status, next.progress_percent, next.predecessor_id ?? null],
    );
    await this.recomputeProgress(Number(cur.project_id));
    return { ...r.rows[0], conflicts: dependents.rows.map((d) => d.task_code) };
  }
  async deleteTask(id: number) {
    const f = await this.db.query(`SELECT project_id FROM btp_schedule_tasks WHERE id=$1 AND organization_id=$2`, [id, this.org()]);
    if (!f.rows[0]) throw new NotFoundException("Tâche introuvable.");
    await this.db.query(`UPDATE btp_schedule_tasks SET predecessor_id=NULL WHERE predecessor_id=$1 AND organization_id=$2`, [id, this.org()]);
    await this.db.query(`DELETE FROM btp_schedule_tasks WHERE id=$1 AND organization_id=$2`, [id, this.org()]);
    await this.recomputeProgress(Number(f.rows[0].project_id));
    return { deleted: true };
  }

  /* ───────────── Budgets, dépenses, phases, journal ───────────── */
  async updateBudget(id: number, dto: UpdateBtpBudgetLineDto) {
    const f = await this.db.query(`SELECT * FROM btp_budget_lines WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, this.org()]);
    const cur = f.rows[0];
    if (!cur) throw new NotFoundException("Ligne de budget introuvable.");
    const next = { ...cur, ...dto };
    await this.assertPhase(Number(cur.project_id), next.phase_id);
    try {
      const r = await this.db.query(`UPDATE btp_budget_lines SET phase_id=$3,category=$4,label=$5,planned_amount=$6,updated_at=NOW() WHERE id=$1 AND organization_id=$2 RETURNING *`, [id, this.org(), next.phase_id ?? null, next.category, next.label, next.planned_amount]);
      return r.rows[0];
    } catch (e: any) {
      if (String(e?.message || e).includes("btp_budget_lines")) throw new BadRequestException("Une ligne de budget porte déjà ce libellé pour ce chantier.");
      throw e;
    }
  }
  async deleteBudget(id: number) {
    const r = await this.db.query(`UPDATE btp_budget_lines SET deleted_at=NOW(), label=label||' #del'||id WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL RETURNING id`, [id, this.org()]);
    if (!r.rows[0]) throw new NotFoundException("Ligne de budget introuvable.");
    return { deleted: true };
  }
  async deleteExpense(id: number) {
    const f = await this.db.query(`SELECT status FROM btp_expenses WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, this.org()]);
    if (!f.rows[0]) throw new NotFoundException("Dépense introuvable.");
    if (f.rows[0].status !== "DRAFT") throw new BadRequestException("Seule une dépense en brouillon peut être supprimée.");
    await this.db.query(`UPDATE btp_expenses SET deleted_at=NOW() WHERE id=$1 AND organization_id=$2`, [id, this.org()]);
    return { deleted: true };
  }
  async deletePhase(id: number) {
    const o = this.org();
    const f = await this.db.query(`SELECT project_id FROM btp_phases WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, o]);
    if (!f.rows[0]) throw new NotFoundException("Phase introuvable.");
    const used = await this.db.query(
      `SELECT (SELECT COUNT(*) FROM btp_expenses WHERE phase_id=$1 AND organization_id=$2 AND deleted_at IS NULL)
            +(SELECT COUNT(*) FROM btp_schedule_tasks WHERE phase_id=$1 AND organization_id=$2 AND deleted_at IS NULL)
            +(SELECT COUNT(*) FROM btp_dqe_lines WHERE phase_id=$1 AND organization_id=$2 AND deleted_at IS NULL)
            +(SELECT COUNT(*) FROM btp_budget_lines WHERE phase_id=$1 AND organization_id=$2 AND deleted_at IS NULL)
            +(SELECT COUNT(*) FROM btp_purchases WHERE phase_id=$1 AND organization_id=$2 AND deleted_at IS NULL)
            +(SELECT COUNT(*) FROM btp_stock_movements WHERE phase_id=$1 AND organization_id=$2 AND deleted_at IS NULL)
            +(SELECT COUNT(*) FROM btp_site_logs WHERE phase_id=$1 AND organization_id=$2 AND deleted_at IS NULL) AS n`,
      [id, o],
    );
    if (Number(used.rows[0].n) > 0) throw new BadRequestException("Cette phase est utilisée (dépenses, tâches, DQE, budget, achats, stock ou journal). Détachez ces éléments avant de la supprimer.");
    await this.db.query(`UPDATE btp_phases SET deleted_at=NOW(), phase_ref=phase_ref||'#del'||id WHERE id=$1 AND organization_id=$2`, [id, o]);
    return { deleted: true };
  }
  async updateLog(id: number, dto: UpdateBtpSiteLogDto) {
    const f = await this.db.query(`SELECT * FROM btp_site_logs WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, this.org()]);
    if (!f.rows[0]) throw new NotFoundException("Entrée du journal introuvable.");
    const n: any = { ...f.rows[0], ...dto };
    const r = await this.db.query(`UPDATE btp_site_logs SET log_type=$3,event_date=$4,title=$5,content=$6,status=$7,updated_by=$8,updated_at=NOW() WHERE id=$1 AND organization_id=$2 RETURNING *`, [id, this.org(), n.log_type, day(n.event_date), n.title, n.content ?? null, n.status, this.user()]);
    return r.rows[0];
  }
  async deleteLog(id: number) {
    const r = await this.db.query(`UPDATE btp_site_logs SET deleted_at=NOW() WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL RETURNING id`, [id, this.org()]);
    if (!r.rows[0]) throw new NotFoundException("Entrée du journal introuvable.");
    return { deleted: true };
  }

  /* ───────────── Fournisseurs ───────────── */
  async suppliers(search?: string) {
    const params: unknown[] = [this.org()];
    let filter = "";
    if (search) {
      params.push(`%${search.replace(/[%_]/g, "\\$&")}%`);
      filter = ` AND (s.name ILIKE $2 ESCAPE '\\' OR COALESCE(s.contact_name,'') ILIKE $2 ESCAPE '\\')`;
    }
    const r = await this.db.query(
      `SELECT s.*, (SELECT COUNT(*) FROM btp_purchases p WHERE p.supplier_id=s.id AND p.deleted_at IS NULL)::INT AS purchase_count,
         COALESCE((SELECT SUM(p.amount) FROM btp_purchases p WHERE p.supplier_id=s.id AND p.deleted_at IS NULL AND p.currency='USD' AND p.status IN ('APPROVED','ORDERED','PARTIAL','RECEIVED')),0)::FLOAT AS total_usd
       FROM btp_suppliers s WHERE s.organization_id=$1 AND s.deleted_at IS NULL${filter} ORDER BY s.name`,
      params,
    );
    return { items: r.rows, total: r.rows.length };
  }
  async createSupplier(dto: UpsertBtpSupplierDto) {
    if (!dto.name) throw new BadRequestException("Le nom du fournisseur est obligatoire.");
    try {
      const r = await this.db.query(
        `INSERT INTO btp_suppliers (organization_id,name,contact_name,phone,email,address,notes,status,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [this.org(), dto.name, dto.contact_name ?? null, dto.phone ?? null, dto.email ?? null, dto.address ?? null, dto.notes ?? null, dto.status ?? "ACTIVE", this.user()],
      );
      return r.rows[0];
    } catch (e: any) {
      if (String(e?.message || e).includes("btp_suppliers_org_name_uidx")) throw new BadRequestException("Ce fournisseur existe déjà.");
      throw e;
    }
  }
  async updateSupplier(id: number, dto: UpsertBtpSupplierDto) {
    const f = await this.db.query(`SELECT * FROM btp_suppliers WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, this.org()]);
    if (!f.rows[0]) throw new NotFoundException("Fournisseur introuvable.");
    const n: any = { ...f.rows[0], ...dto };
    try {
      const r = await this.db.query(`UPDATE btp_suppliers SET name=$3,contact_name=$4,phone=$5,email=$6,address=$7,notes=$8,status=$9,updated_at=NOW() WHERE id=$1 AND organization_id=$2 RETURNING *`, [id, this.org(), n.name, n.contact_name ?? null, n.phone ?? null, n.email ?? null, n.address ?? null, n.notes ?? null, n.status]);
      return r.rows[0];
    } catch (e: any) {
      if (String(e?.message || e).includes("btp_suppliers_org_name_uidx")) throw new BadRequestException("Ce fournisseur existe déjà.");
      throw e;
    }
  }
  async deleteSupplier(id: number) {
    const used = await this.db.query(`SELECT COUNT(*)::INT AS n FROM btp_purchases WHERE supplier_id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [id, this.org()]);
    if (used.rows[0].n > 0) throw new BadRequestException("Ce fournisseur a des achats : passez-le en inactif plutôt que de le supprimer.");
    const r = await this.db.query(`UPDATE btp_suppliers SET deleted_at=NOW() WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL RETURNING id`, [id, this.org()]);
    if (!r.rows[0]) throw new NotFoundException("Fournisseur introuvable.");
    return { deleted: true };
  }

  /* ───────────── Achats : demande → commande → réception ───────────── */
  private async supplierName(supplierId?: number | null) {
    if (!supplierId) return null;
    const r = await this.db.query(`SELECT name FROM btp_suppliers WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL`, [supplierId, this.org()]);
    if (!r.rows[0]) throw new BadRequestException("Fournisseur introuvable.");
    return r.rows[0].name as string;
  }
  private checkItems(items: BtpPurchaseItemDto[] | undefined) {
    if (!items?.length) throw new BadRequestException("Ajoutez au moins un article.");
  }
  private total(items: BtpPurchaseItemDto[]) {
    return Math.round(items.reduce((s, i) => s + Number(i.quantity) * Number(i.unit_price), 0) * 100) / 100;
  }
  private async nextReference(client: any) {
    const year = new Date().getFullYear();
    const r = await client.query(`SELECT COALESCE(MAX(NULLIF(regexp_replace(reference,'^DA-\\d{4}-',''),'')::INT),0) AS n FROM btp_purchases WHERE organization_id=$1 AND reference ~ $2`, [this.org(), `^DA-${year}-\\d+$`]);
    return `DA-${year}-${String(Number(r.rows[0].n) + 1).padStart(4, "0")}`;
  }
  async getPurchase(id: number): Promise<any> {
    const p = await this.db.query(
      `SELECT p.*, pr.name AS project_name, ph.name AS phase_name FROM btp_purchases p JOIN btp_projects pr ON pr.id=p.project_id AND pr.organization_id=p.organization_id LEFT JOIN btp_phases ph ON ph.id=p.phase_id WHERE p.id=$1 AND p.organization_id=$2 AND p.deleted_at IS NULL`,
      [id, this.org()],
    );
    if (!p.rows[0]) throw new NotFoundException("Achat introuvable.");
    const items = await this.db.query(`SELECT id,material_name,unit,quantity::FLOAT,unit_price::FLOAT,received_quantity::FLOAT,(quantity*unit_price)::FLOAT AS total FROM btp_purchase_items WHERE purchase_id=$1 AND organization_id=$2 AND deleted_at IS NULL ORDER BY id`, [id, this.org()]);
    return { ...p.rows[0], items: items.rows };
  }
  async createPurchase(dto: CreateBtpPurchaseRequestDto) {
    const project = await this.project(dto.project_id);
    await this.assertPhase(dto.project_id, dto.phase_id);
    this.checkItems(dto.items);
    const supplierName = await this.supplierName(dto.supplier_id);
    const id = await this.db.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1::INT, 7001)", [this.org()]);
      const ref = dto.reference || (await this.nextReference(client));
      let p;
      try {
        p = await client.query(
          `INSERT INTO btp_purchases (organization_id,project_id,phase_id,document_type,reference,supplier_id,supplier_name,category,description,document_date,expected_date,amount,currency,status,created_by,updated_by) VALUES ($1,$2,$3,'REQUEST',$4,$5,$6,$7,$8,$9,$10,$11,$12,'DRAFT',$13,$13) RETURNING id`,
          [this.org(), dto.project_id, dto.phase_id ?? null, ref, dto.supplier_id ?? null, supplierName, dto.category ?? "MATERIALS", dto.description, dto.document_date, dto.expected_date ?? null, this.total(dto.items), dto.currency ?? project.currency, this.user()],
        );
      } catch (e: any) {
        if (String(e?.message || e).includes("reference")) throw new BadRequestException("Cette référence d'achat existe déjà.");
        throw e;
      }
      for (const it of dto.items)
        await client.query(`INSERT INTO btp_purchase_items (organization_id,purchase_id,material_name,unit,quantity,unit_price) VALUES ($1,$2,$3,$4,$5,$6)`, [this.org(), p.rows[0].id, it.material_name.trim(), it.unit.trim(), it.quantity, it.unit_price]);
      return Number(p.rows[0].id);
    });
    return this.getPurchase(id);
  }
  async updatePurchase(id: number, dto: UpdateBtpPurchaseRequestDto) {
    const cur = await this.getPurchase(id);
    if (cur.status !== "DRAFT") throw new BadRequestException("Seule une demande en brouillon peut être modifiée.");
    if (dto.phase_id !== undefined) await this.assertPhase(Number(cur.project_id), dto.phase_id);
    const supplierId = dto.supplier_id !== undefined ? dto.supplier_id : cur.supplier_id;
    const supplierName = supplierId ? await this.supplierName(supplierId) : null;
    if (dto.items) this.checkItems(dto.items);
    await this.db.transaction(async (client) => {
      await client.query(
        `UPDATE btp_purchases SET phase_id=$3,supplier_id=$4,supplier_name=$5,category=$6,description=$7,document_date=$8,expected_date=$9,amount=$10,updated_by=$11,updated_at=NOW() WHERE id=$1 AND organization_id=$2`,
        [id, this.org(), dto.phase_id !== undefined ? dto.phase_id : cur.phase_id, supplierId ?? null, supplierName, dto.category ?? cur.category, dto.description ?? cur.description, dto.document_date ?? day(cur.document_date), dto.expected_date !== undefined ? dto.expected_date : day(cur.expected_date), dto.items ? this.total(dto.items) : cur.amount, this.user()],
      );
      if (dto.items) {
        await client.query(`DELETE FROM btp_purchase_items WHERE purchase_id=$1 AND organization_id=$2`, [id, this.org()]);
        for (const it of dto.items)
          await client.query(`INSERT INTO btp_purchase_items (organization_id,purchase_id,material_name,unit,quantity,unit_price) VALUES ($1,$2,$3,$4,$5,$6)`, [this.org(), id, it.material_name.trim(), it.unit.trim(), it.quantity, it.unit_price]);
      }
    });
    return this.getPurchase(id);
  }
  async deletePurchase(id: number) {
    const cur = await this.getPurchase(id);
    if (!["DRAFT", "CANCELLED"].includes(cur.status)) throw new BadRequestException("Seule une demande en brouillon ou annulée peut être supprimée.");
    await this.db.query(`UPDATE btp_purchases SET deleted_at=NOW(), reference=reference||'#del'||id WHERE id=$1 AND organization_id=$2`, [id, this.org()]);
    return { deleted: true };
  }
  async transitionPurchase(id: number, dto: TransitionBtpPurchaseDto) {
    const cur = await this.getPurchase(id);
    const rules: Record<string, [string[], string]> = {
      submit: [["DRAFT"], "PENDING"],
      order: [["APPROVED"], "ORDERED"],
      cancel: [["DRAFT", "PENDING", "APPROVED", "ORDERED"], "CANCELLED"],
      reopen: [["PENDING", "CANCELLED"], "DRAFT"],
    };
    const [from, to] = rules[dto.action];
    if (!from.includes(cur.status)) throw new BadRequestException(`Action impossible depuis le statut ${cur.status}.`);
    if (dto.action === "order" && !cur.supplier_id) throw new BadRequestException("Choisissez un fournisseur avant de passer commande.");
    if (dto.action === "cancel" && cur.items.some((i: any) => Number(i.received_quantity) > 0)) throw new BadRequestException("Une partie a déjà été réceptionnée : annulation impossible.");
    await this.db.query(`UPDATE btp_purchases SET status=$3::text, document_type=CASE WHEN $3::text='ORDERED' THEN 'ORDER' WHEN $3::text='DRAFT' THEN 'REQUEST' ELSE document_type END, updated_by=$4, updated_at=NOW() WHERE id=$1 AND organization_id=$2`, [id, this.org(), to, this.user()]);
    return this.getPurchase(id);
  }
  async approvePurchase(id: number) {
    const cur = await this.getPurchase(id);
    if (cur.status !== "PENDING") throw new BadRequestException("Seule une demande en attente peut être approuvée.");
    await this.db.query(`UPDATE btp_purchases SET status='APPROVED', approved_by=$3, approved_at=NOW(), updated_by=$3, updated_at=NOW() WHERE id=$1 AND organization_id=$2`, [id, this.org(), this.user()]);
    return this.getPurchase(id);
  }
  async receivePurchase(id: number, dto: ReceiveBtpPurchaseDto) {
    const cur = await this.getPurchase(id);
    if (!["ORDERED", "PARTIAL"].includes(cur.status)) throw new BadRequestException("Seule une commande passée peut être réceptionnée.");
    const lines = dto.lines.filter((l) => Number(l.quantity) > 0);
    if (!lines.length) throw new BadRequestException("Saisissez au moins une quantité reçue.");
    await this.db.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1::INT, $2::INT)", [this.org(), cur.project_id]);
      for (const l of lines) {
        const item = cur.items.find((i: any) => Number(i.id) === Number(l.item_id));
        if (!item) throw new BadRequestException("Article inconnu pour cet achat.");
        const remaining = Number(item.quantity) - Number(item.received_quantity);
        if (Number(l.quantity) > remaining + 1e-9) throw new BadRequestException(`${item.material_name} : reste à recevoir ${remaining} ${item.unit}.`);
        await client.query(`UPDATE btp_purchase_items SET received_quantity=received_quantity+$3 WHERE id=$1 AND organization_id=$2`, [item.id, this.org(), l.quantity]);
        await client.query(
          `INSERT INTO btp_stock_movements (organization_id,project_id,phase_id,movement_type,movement_date,material_name,quantity,unit,reference,notes,created_by) VALUES ($1,$2,$3,'IN',$4,$5,$6,$7,$8,$9,$10)`,
          [this.org(), cur.project_id, cur.phase_id ?? null, dto.receipt_date, item.material_name, l.quantity, item.unit, cur.reference, `Réception ${cur.reference}${cur.supplier_name ? ` – ${cur.supplier_name}` : ""}`, this.user()],
        );
      }
      const left = await client.query(`SELECT COUNT(*)::INT AS n FROM btp_purchase_items WHERE purchase_id=$1 AND organization_id=$2 AND deleted_at IS NULL AND received_quantity < quantity`, [id, this.org()]);
      const full = left.rows[0].n === 0;
      await client.query(`UPDATE btp_purchases SET status=$3::text, document_type=CASE WHEN $3::text='RECEIVED' THEN 'DELIVERY' ELSE document_type END, received_at=CASE WHEN $3::text='RECEIVED' THEN NOW() ELSE received_at END, updated_by=$4, updated_at=NOW() WHERE id=$1 AND organization_id=$2`, [id, this.org(), full ? "RECEIVED" : "PARTIAL", this.user()]);
    });
    return this.getPurchase(id);
  }
}
