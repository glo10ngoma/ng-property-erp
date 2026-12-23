import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useAuth } from "../../../core/auth/AuthContext";
import { BtpModulePage, BtpNotice } from "../components/BtpUi";
import {
  Bar, Empty, FormDialog, Pill, Toolbar, btp, categoryOptions, confirmAsk, errMsg, fmtDate, money, num, todayKin, useLoad, CATEGORY_LABELS,
  type FieldSpec,
} from "../components/BtpWorkspaceKit";
import { PurchasesPanel } from "./BtpPurchasesPanel";
import { PlanningPanel } from "./BtpPlanningPanel";

type TabKey = "overview" | "phases" | "budget" | "expenses" | "purchases" | "stock" | "dqe" | "planning" | "journal";
const TABS: [TabKey, string][] = [
  ["overview", "Vue d’ensemble"], ["phases", "Phases"], ["budget", "Budget"], ["expenses", "Dépenses"], ["purchases", "Achats"],
  ["stock", "Stock"], ["dqe", "DQE"], ["planning", "Planning"], ["journal", "Journal"],
];
const PROJECT_LABEL: Record<string, string> = { DRAFT: "Brouillon", ACTIVE: "Actif", PAUSED: "En pause", COMPLETED: "Terminé", ARCHIVED: "Archivé" };
const PHASE_LABEL: Record<string, string> = { NOT_STARTED: "Non démarrée", IN_PROGRESS: "En cours", BLOCKED: "Bloquée", COMPLETED: "Terminée", CANCELLED: "Annulée" };
const phaseTone = (s: string) => (s === "COMPLETED" ? "green" : s === "IN_PROGRESS" ? "blue" : s === "BLOCKED" ? "red" : "grey") as any;

export function BtpProjectWorkspacePage() {
  const { id } = useParams();
  const projectId = Number(id);
  const { can } = useAuth() as any;
  const [tab, setTab] = useState<TabKey>("overview");
  const ov = useLoad(() => btp.get(`projects/${projectId}/overview`), [projectId]);
  const phases = useLoad(() => btp.get(`projects/${projectId}`), [projectId]);
  const reloadAll = () => { ov.reload(); phases.reload(); };
  const o = ov.data;
  const project = o?.project;
  const currency: string = o?.currency || "USD";
  const phaseOptions = useMemo(() => (phases.data?.phases || []).map((p: any) => ({ value: p.id, label: `${p.phase_ref} · ${p.name}` })), [phases.data]);
  const canEdit = !can || can("btp.projects.update") || can("btp.phases.manage");

  return (
    <BtpModulePage
      title={project ? project.name : "Chantier"}
      subtitle={project ? `${project.project_ref} · ${project.client_name || "Client non renseigné"}${project.location_label ? ` · ${project.location_label}` : ""}` : "Chargement…"}
      activeTab="projects"
      action={project ? (
        <div className="ws2-head-actions">
          <Pill tone={project.status === "ACTIVE" ? "green" : project.status === "PAUSED" ? "amber" : "grey"}>{PROJECT_LABEL[project.status] || project.status}</Pill>
          <Link className="sales-v21-btn" to="/btp/projects">← Chantiers</Link>
          {canEdit ? <Link className="sales-v21-btn sales-v21-btn-primary" to={`/btp/projects/${project.id}/edit`}>Modifier le chantier</Link> : null}
        </div>
      ) : undefined}
    >
      {ov.error ? <BtpNotice tone="danger">{ov.error}</BtpNotice> : null}
      <nav className="ws2-tabs" role="tablist" aria-label="Sections du chantier">
        {TABS.map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "is-active" : ""} onClick={() => setTab(key)}>{label}</button>
        ))}
      </nav>
      {!o ? <Empty title={ov.loading ? "Chargement du chantier…" : "Chantier introuvable"} /> : (
        <div className="ws2-panel">
          {tab === "overview" && <OverviewPanel o={o} go={setTab} />}
          {tab === "phases" && <PhasesPanel projectId={projectId} phases={phases.data?.phases || []} onChange={reloadAll} />}
          {tab === "budget" && <BudgetPanel projectId={projectId} currency={currency} phaseOptions={phaseOptions} onChange={ov.reload} />}
          {tab === "expenses" && <ExpensesPanel projectId={projectId} currency={currency} phaseOptions={phaseOptions} onChange={ov.reload} />}
          {tab === "purchases" && <PurchasesPanel projectId={projectId} currency={currency} phaseOptions={phaseOptions} onChange={ov.reload} />}
          {tab === "stock" && <StockPanel projectId={projectId} phaseOptions={phaseOptions} onChange={ov.reload} />}
          {tab === "dqe" && <DqePanel projectId={projectId} currency={currency} phaseOptions={phaseOptions} budgetTotal={o.budget.total} onChange={ov.reload} />}
          {tab === "planning" && <PlanningPanel projectId={projectId} phaseOptions={phaseOptions} onChange={reloadAll} />}
          {tab === "journal" && <JournalPanel projectId={projectId} phaseOptions={phaseOptions} onChange={ov.reload} />}
        </div>
      )}
    </BtpModulePage>
  );
}

/* ─────────── Vue d'ensemble ─────────── */
function OverviewPanel({ o, go }: { o: any; go: (t: TabKey) => void }) {
  const cur = o.currency;
  const p = o.project;
  const budget = Number(o.budget.total) || Number(p.planned_budget) || 0;
  const spent = o.spent.approved;
  const committed = o.committed.committed;
  const pctSpent = budget ? (spent / budget) * 100 : 0;
  const pctCommitted = budget ? (committed / budget) * 100 : 0;
  const late = Number(o.schedule.late);
  const alerts: { tone: "red" | "amber" | "blue"; text: string; tab: TabKey }[] = [];
  if (late) alerts.push({ tone: "red", text: `${late} tâche(s) en retard sur le planning`, tab: "planning" });
  if (Number(o.schedule.blocked)) alerts.push({ tone: "red", text: `${o.schedule.blocked} tâche(s) bloquée(s)`, tab: "planning" });
  if (budget && spent > budget) alerts.push({ tone: "red", text: `Budget dépassé de ${money(spent - budget, cur)}`, tab: "budget" });
  else if (budget && pctSpent + 0 > 85) alerts.push({ tone: "amber", text: `${pctSpent.toFixed(0)} % du budget déjà dépensé`, tab: "budget" });
  if (budget && committed > budget) alerts.push({ tone: "amber", text: `Engagements (${money(committed, cur)}) supérieurs au budget`, tab: "budget" });
  if (o.spent.pending_expenses) alerts.push({ tone: "amber", text: `${o.spent.pending_expenses} dépense(s) en brouillon à valider`, tab: "expenses" });
  if (o.committed.to_approve) alerts.push({ tone: "amber", text: `${o.committed.to_approve} demande(s) d’achat à approuver`, tab: "purchases" });
  if (o.committed.to_receive) alerts.push({ tone: "blue", text: `${o.committed.to_receive} commande(s) à réceptionner`, tab: "purchases" });
  if (o.logs.open_incidents) alerts.push({ tone: "red", text: `${o.logs.open_incidents} incident(s) ouvert(s)`, tab: "journal" });
  if (p.planned_end_date && !["COMPLETED", "ARCHIVED"].includes(p.status) && String(p.planned_end_date).slice(0, 10) < todayKin())
    alerts.push({ tone: "red", text: `Date de fin prévue dépassée (${fmtDate(p.planned_end_date)})`, tab: "planning" });
  const hasPlan = Number(o.schedule.total) > 0;
  return (
    <>
      <div className="ws2-kpis">
        <div className="ws2-kpi"><span>Avancement</span><strong>{Number(p.progress_percent).toFixed(1)} %</strong>
          <Bar value={p.progress_percent} expected={hasPlan ? o.schedule.expected : undefined} />
          <small>{hasPlan ? (o.schedule.delay_points > 1 ? `${o.schedule.delay_points} pts de retard sur le prévu` : "Conforme au planning") : "Sans planning : avancement saisi à la main"}</small></div>
        <div className="ws2-kpi"><span>Budget</span><strong>{money(budget, cur)}</strong>
          <Bar value={pctSpent} tone={pctSpent > 100 ? "red" : pctSpent > 85 ? "amber" : "green"} expected={pctCommitted} />
          <small>Dépensé {money(spent, cur)} · engagé {money(committed, cur)}</small></div>
        <div className="ws2-kpi"><span>Reste disponible</span><strong className={budget - spent < 0 ? "neg" : ""}>{money(budget - spent, cur)}</strong><small>Après dépenses approuvées</small></div>
        <div className="ws2-kpi"><span>DQE estimatif</span><strong>{money(o.dqe.total, cur)}</strong><small>{o.dqe.lines} ligne(s)</small></div>
        <div className="ws2-kpi"><span>Planning</span><strong>{o.schedule.completed}/{o.schedule.total} tâches</strong><small>{o.schedule.first_start ? `${fmtDate(o.schedule.first_start)} → ${fmtDate(o.schedule.last_end)}` : "Aucune tâche"}</small></div>
        <div className="ws2-kpi"><span>Stock</span><strong>{o.stock.materials} matériau(x)</strong><small>{o.purchases.total} achat(s) enregistré(s)</small></div>
      </div>
      <div className="ws2-two">
        <section className="ws2-card">
          <h3>Points d’attention</h3>
          {alerts.length ? <ul className="ws2-alerts">{alerts.map((a, i) => <li key={i}><Pill tone={a.tone}>{a.tone === "red" ? "Urgent" : a.tone === "amber" ? "À suivre" : "Info"}</Pill><span>{a.text}</span><button className="ws2-link" onClick={() => go(a.tab)}>Ouvrir →</button></li>)}</ul>
            : <Empty title="Rien à signaler" hint="Aucun retard, dépassement ni validation en attente." />}
        </section>
        <section className="ws2-card">
          <h3>Informations</h3>
          <dl className="ws2-dl">
            <div><dt>Responsable</dt><dd>{p.manager_name || "—"}</dd></div>
            <div><dt>Client</dt><dd>{p.client_name || "—"}</dd></div>
            <div><dt>Début</dt><dd>{fmtDate(p.start_date)}</dd></div>
            <div><dt>Fin prévue</dt><dd>{fmtDate(p.planned_end_date)}</dd></div>
            <div className="span2"><dt>Description</dt><dd>{p.description || "—"}</dd></div>
          </dl>
        </section>
      </div>
      <section className="ws2-card">
        <h3>Avancement par phase</h3>
        {o.phases.length ? (
          <div className="ws2-phase-list">
            {o.phases.map((ph: any) => (
              <div key={ph.id} className="ws2-phase-row">
                <div><strong>{ph.name}</strong><small>{ph.phase_ref} · {ph.task_count} tâche(s)</small></div>
                <Bar value={ph.progress_percent} tone={ph.status === "COMPLETED" ? "green" : "blue"} />
                <span>{Number(ph.progress_percent).toFixed(0)} %</span>
                <span className={ph.planned_budget && ph.spent > ph.planned_budget ? "neg" : ""}>{money(ph.spent, cur)} / {money(ph.planned_budget, cur)}</span>
                <Pill tone={phaseTone(ph.status)}>{PHASE_LABEL[ph.status] || ph.status}</Pill>
              </div>
            ))}
          </div>
        ) : <Empty title="Aucune phase" hint="Créez les phases dans l’onglet Phases." />}
      </section>
    </>
  );
}

/* ─────────── Phases ─────────── */
function PhasesPanel({ projectId, phases, onChange }: { projectId: number; phases: any[]; onChange: () => void }) {
  const [edit, setEdit] = useState<any | null | false>(false);
  const fields: FieldSpec[] = [
    { name: "phase_ref", label: "Référence", required: true }, { name: "name", label: "Nom de la phase", required: true },
    { name: "status", label: "Statut", type: "select", required: true, options: Object.entries(PHASE_LABEL).map(([value, label]) => ({ value, label })) },
    { name: "planned_budget", label: "Budget prévu", type: "number", step: "0.01", min: "0" },
    { name: "start_date", label: "Début", type: "date" }, { name: "planned_end_date", label: "Fin prévue", type: "date" },
    { name: "description", label: "Description", type: "textarea" },
  ];
  const save = async (v: Record<string, any>) => {
    const body = { phase_ref: v.phase_ref, name: v.name, status: v.status, description: v.description || undefined, start_date: v.start_date || undefined, planned_end_date: v.planned_end_date || undefined, planned_budget: Number(v.planned_budget || 0) };
    if (edit && edit.id) await btp.patch(`phases/${edit.id}`, body); else await btp.post("phases", { ...body, project_id: projectId, sort_order: (phases.length + 1) * 10 });
    onChange();
  };
  const remove = async (ph: any) => {
    if (!confirmAsk(`Supprimer la phase « ${ph.name} » ?`)) return;
    try { await btp.del(`phases/${ph.id}`); onChange(); } catch (e) { window.alert(errMsg(e)); }
  };
  return (
    <section className="ws2-card">
      <Toolbar><div><h3>Phases du chantier</h3><p>Découpage opérationnel et budgétaire. L’avancement se calcule depuis le planning quand des tâches sont rattachées.</p></div>
        <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setEdit(null)}>+ Nouvelle phase</button></Toolbar>
      {phases.length ? <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Réf.</th><th>Phase</th><th>Période</th><th>Avancement</th><th className="r">Budget</th><th>Statut</th><th /></tr></thead><tbody>
        {phases.map((ph) => <tr key={ph.id}><td>{ph.phase_ref}</td><td><strong>{ph.name}</strong></td><td>{fmtDate(ph.start_date)} → {fmtDate(ph.planned_end_date)}</td>
          <td><div className="ws2-inline-bar"><Bar value={ph.progress_percent} /><span>{Number(ph.progress_percent).toFixed(0)} %</span></div></td>
          <td className="r">{num(ph.planned_budget)}</td><td><Pill tone={phaseTone(ph.status)}>{PHASE_LABEL[ph.status] || ph.status}</Pill></td>
          <td className="r nowrap"><button className="ws2-link" onClick={() => setEdit(ph)}>Modifier</button><button className="ws2-link danger" onClick={() => remove(ph)}>Supprimer</button></td></tr>)}
      </tbody></table></div> : <Empty title="Aucune phase" hint="Ajoutez les lots ou étapes du chantier." />}
      {edit !== false && <FormDialog title={edit ? "Modifier la phase" : "Nouvelle phase"} fields={fields} onClose={() => setEdit(false)} onSubmit={save}
        initial={edit ? { ...edit, start_date: edit.start_date?.slice(0, 10) || "", planned_end_date: edit.planned_end_date?.slice(0, 10) || "" } : { phase_ref: `PH-${String(phases.length + 1).padStart(2, "0")}`, status: "NOT_STARTED", planned_budget: 0 }} />}
    </section>
  );
}

/* ─────────── Budget ─────────── */
function BudgetPanel({ projectId, currency, phaseOptions, onChange }: { projectId: number; currency: string; phaseOptions: any[]; onChange: () => void }) {
  const { data, reload } = useLoad(() => btp.get("budgets", { project_id: projectId }), [projectId]);
  const [edit, setEdit] = useState<any | null | false>(false);
  const rows: any[] = data?.items || [];
  const tot = rows.reduce((a, r) => ({ plan: a.plan + Number(r.planned_amount), spent: a.spent + Number(r.spent), com: a.com + Number(r.committed) }), { plan: 0, spent: 0, com: 0 });
  const fields: FieldSpec[] = [
    { name: "category", label: "Catégorie", type: "select", required: true, options: categoryOptions },
    { name: "label", label: "Libellé", required: true },
    { name: "planned_amount", label: `Montant prévu (${currency})`, type: "number", step: "0.01", min: "0", required: true },
    { name: "phase_id", label: "Phase", type: "select", options: phaseOptions },
  ];
  const save = async (v: Record<string, any>) => {
    const body = { category: v.category, label: v.label, planned_amount: Number(v.planned_amount), phase_id: v.phase_id ? Number(v.phase_id) : null };
    if (edit && edit.id) await btp.patch(`budgets/${edit.id}`, body); else await btp.post("budgets", { ...body, project_id: projectId, phase_id: body.phase_id || undefined });
    reload(); onChange();
  };
  const remove = async (r: any) => { if (!confirmAsk(`Supprimer la ligne « ${r.label} » ?`)) return; try { await btp.del(`budgets/${r.id}`); reload(); onChange(); } catch (e) { window.alert(errMsg(e)); } };
  return (
    <section className="ws2-card">
      <Toolbar><div><h3>Budget et réalisé</h3><p>Le réalisé vient des dépenses approuvées ou payées, l’engagé des achats approuvés ou commandés (même catégorie).</p></div>
        <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setEdit(null)}>+ Ligne de budget</button></Toolbar>
      {rows.length ? <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Catégorie</th><th>Libellé</th><th>Phase</th><th className="r">Prévu</th><th className="r">Engagé</th><th className="r">Dépensé</th><th className="r">Reste</th><th>Consommation</th><th /></tr></thead><tbody>
        {rows.map((r) => { const used = Number(r.planned_amount) ? (Number(r.spent) / Number(r.planned_amount)) * 100 : 0; return (
          <tr key={r.id}><td>{CATEGORY_LABELS[r.category] || r.category}</td><td><strong>{r.label}</strong></td><td>{r.phase_name || "—"}</td>
            <td className="r">{num(r.planned_amount)}</td><td className="r">{num(r.committed)}</td><td className="r">{num(r.spent)}</td>
            <td className={`r ${Number(r.planned_amount) - Number(r.spent) < 0 ? "neg" : ""}`}>{num(Number(r.planned_amount) - Number(r.spent))}</td>
            <td><div className="ws2-inline-bar"><Bar value={used} tone={used > 100 ? "red" : used > 85 ? "amber" : "green"} /><span>{used.toFixed(0)} %</span></div></td>
            <td className="r nowrap"><button className="ws2-link" onClick={() => setEdit(r)}>Modifier</button><button className="ws2-link danger" onClick={() => remove(r)}>Supprimer</button></td></tr>); })}
        <tr className="ws2-total"><td colSpan={3}>Total ({currency})</td><td className="r">{num(tot.plan)}</td><td className="r">{num(tot.com)}</td><td className="r">{num(tot.spent)}</td><td className="r">{num(tot.plan - tot.spent)}</td><td colSpan={2} /></tr>
      </tbody></table></div> : <Empty title="Aucune ligne de budget" hint="Ajoutez des lignes par catégorie pour suivre le réalisé." />}
      {edit !== false && <FormDialog title={edit ? "Modifier la ligne" : "Nouvelle ligne de budget"} fields={fields} onClose={() => setEdit(false)} onSubmit={save}
        initial={edit ? { ...edit, phase_id: edit.phase_id || "" } : { category: "MATERIALS", planned_amount: "" }} />}
    </section>
  );
}

/* ─────────── Dépenses ─────────── */
const EXP_LABEL: Record<string, string> = { DRAFT: "Brouillon", APPROVED: "Approuvée", PAID: "Payée", CANCELLED: "Annulée" };
function ExpensesPanel({ projectId, currency, phaseOptions, onChange }: { projectId: number; currency: string; phaseOptions: any[]; onChange: () => void }) {
  const { data, reload } = useLoad(() => btp.get("expenses", { project_id: projectId }), [projectId]);
  const [edit, setEdit] = useState<any | null | false>(false);
  const rows: any[] = data?.items || [];
  const fields: FieldSpec[] = [
    { name: "expense_date", label: "Date", type: "date", required: true }, { name: "category", label: "Catégorie", type: "select", required: true, options: categoryOptions },
    { name: "description", label: "Description", required: true, span: 2 }, { name: "supplier_name", label: "Fournisseur" }, { name: "reference", label: "Référence" },
    { name: "amount", label: `Montant (${currency})`, type: "number", step: "0.01", min: "0.01", required: true },
    { name: "payment_method", label: "Mode de paiement", type: "select", options: [{ value: "CASH", label: "Espèces" }, { value: "BANK", label: "Banque" }, { value: "MOBILE", label: "Mobile money" }] },
    { name: "phase_id", label: "Phase", type: "select", options: phaseOptions },
    ...(edit && edit.id ? [{ name: "status", label: "Statut", type: "select", required: true, options: Object.entries(EXP_LABEL).map(([value, label]) => ({ value, label })) } as FieldSpec] : []),
  ];
  const save = async (v: Record<string, any>) => {
    const body: any = { expense_date: v.expense_date, category: v.category, description: v.description, supplier_name: v.supplier_name || undefined, reference: v.reference || undefined, amount: Number(v.amount), payment_method: v.payment_method || undefined, phase_id: v.phase_id ? Number(v.phase_id) : undefined };
    if (edit && edit.id) { body.status = v.status; body.phase_id = v.phase_id ? Number(v.phase_id) : null; await btp.patch(`expenses/${edit.id}`, body); }
    else await btp.post("expenses", { ...body, project_id: projectId, currency });
    reload(); onChange();
  };
  const setStatus = async (r: any, status: string) => { try { await btp.patch(`expenses/${r.id}`, { status }); reload(); onChange(); } catch (e) { window.alert(errMsg(e)); } };
  const remove = async (r: any) => { if (!confirmAsk("Supprimer cette dépense en brouillon ?")) return; try { await btp.del(`expenses/${r.id}`); reload(); onChange(); } catch (e) { window.alert(errMsg(e)); } };
  const total = rows.filter((r) => ["APPROVED", "PAID"].includes(r.status)).reduce((s, r) => s + Number(r.amount), 0);
  return (
    <section className="ws2-card">
      <Toolbar><div><h3>Dépenses du chantier</h3><p>Seules les dépenses approuvées ou payées comptent dans le réalisé : {money(total, currency)}.</p></div>
        <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setEdit(null)}>+ Nouvelle dépense</button></Toolbar>
      {rows.length ? <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Date</th><th>Catégorie</th><th>Description</th><th>Fournisseur</th><th>Phase</th><th className="r">Montant</th><th>Statut</th><th /></tr></thead><tbody>
        {rows.map((r) => <tr key={r.id}><td>{fmtDate(r.expense_date)}</td><td>{CATEGORY_LABELS[r.category] || r.category}</td><td><strong>{r.description}</strong>{r.reference ? <small className="ws2-sub">{r.reference}</small> : null}</td>
          <td>{r.supplier_name || "—"}</td><td>{r.phase_name || "—"}</td><td className="r">{num(r.amount)} {r.currency}</td>
          <td><Pill tone={r.status === "PAID" ? "green" : r.status === "APPROVED" ? "blue" : r.status === "CANCELLED" ? "red" : "amber"}>{EXP_LABEL[r.status] || r.status}</Pill></td>
          <td className="r nowrap">
            {r.status === "DRAFT" && <button className="ws2-link" onClick={() => setStatus(r, "APPROVED")}>Approuver</button>}
            {r.status === "APPROVED" && <button className="ws2-link" onClick={() => setStatus(r, "PAID")}>Marquer payée</button>}
            <button className="ws2-link" onClick={() => setEdit(r)}>Modifier</button>
            {r.status === "DRAFT" && <button className="ws2-link danger" onClick={() => remove(r)}>Supprimer</button>}</td></tr>)}
      </tbody></table></div> : <Empty title="Aucune dépense" hint="Enregistrez la première dépense du chantier." />}
      {edit !== false && <FormDialog title={edit ? "Modifier la dépense" : "Nouvelle dépense"} fields={fields} onClose={() => setEdit(false)} onSubmit={save}
        initial={edit ? { ...edit, expense_date: String(edit.expense_date).slice(0, 10), phase_id: edit.phase_id || "", payment_method: edit.payment_method || "" } : { expense_date: todayKin(), category: "MATERIALS" }} />}
    </section>
  );
}

/* ─────────── Stock ─────────── */
const MOVE_LABEL: Record<string, string> = { IN: "Entrée", OUT: "Sortie", RETURN: "Retour", ADJUSTMENT: "Ajustement (−)" };
function StockPanel({ projectId, phaseOptions, onChange }: { projectId: number; phaseOptions: any[]; onChange: () => void }) {
  const bal = useLoad(() => btp.get("stock-balances", { project_id: projectId }), [projectId]);
  const mov = useLoad(() => btp.get("stock-movements", { project_id: projectId }), [projectId]);
  const [open, setOpen] = useState<string | false>(false);
  const refresh = () => { bal.reload(); mov.reload(); onChange(); };
  const fields: FieldSpec[] = [
    { name: "movement_type", label: "Mouvement", type: "select", required: true, options: Object.entries(MOVE_LABEL).map(([value, label]) => ({ value, label })) },
    { name: "movement_date", label: "Date", type: "date", required: true }, { name: "material_name", label: "Matériau", required: true, span: 2 },
    { name: "quantity", label: "Quantité", type: "number", step: "0.001", min: "0.001", required: true }, { name: "unit", label: "Unité", required: true },
    { name: "phase_id", label: "Phase", type: "select", options: phaseOptions }, { name: "reference", label: "Référence" }, { name: "notes", label: "Notes", type: "textarea" },
  ];
  const save = async (v: Record<string, any>) => {
    await btp.post("stock-movements", { project_id: projectId, movement_type: v.movement_type, movement_date: v.movement_date, material_name: v.material_name, quantity: Number(v.quantity), unit: v.unit, phase_id: v.phase_id ? Number(v.phase_id) : undefined, reference: v.reference || undefined, notes: v.notes || undefined });
    refresh();
  };
  const balances: any[] = bal.data?.items || [];
  const moves: any[] = mov.data?.items || [];
  return (
    <>
      <section className="ws2-card">
        <Toolbar><div><h3>Stock sur le chantier</h3><p>Les réceptions d’achats alimentent le stock automatiquement. Une sortie supérieure au disponible est refusée.</p></div>
          <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setOpen("new")}>+ Mouvement de stock</button></Toolbar>
        {balances.length ? <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Matériau</th><th>Unité</th><th className="r">Disponible</th><th /></tr></thead><tbody>
          {balances.map((b) => <tr key={`${b.material_name}${b.unit}`}><td><strong>{b.material_name}</strong></td><td>{b.unit}</td><td className={`r ${b.available <= 0 ? "neg" : ""}`}>{num(b.available)}</td>
            <td className="r"><button className="ws2-link" onClick={() => setOpen(`out:${b.material_name}|${b.unit}`)}>Sortie</button></td></tr>)}
        </tbody></table></div> : <Empty title="Stock vide" hint="Réceptionnez un achat ou enregistrez une entrée." />}
      </section>
      <section className="ws2-card">
        <h3>Historique des mouvements</h3>
        {moves.length ? <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Date</th><th>Type</th><th>Matériau</th><th className="r">Quantité</th><th>Référence</th><th>Notes</th></tr></thead><tbody>
          {moves.map((m) => <tr key={m.id}><td>{fmtDate(m.movement_date)}</td><td><Pill tone={["IN", "RETURN"].includes(m.movement_type) ? "green" : "amber"}>{MOVE_LABEL[m.movement_type] || m.movement_type}</Pill></td><td>{m.material_name}</td><td className="r">{num(m.quantity)} {m.unit}</td><td>{m.reference || "—"}</td><td>{m.notes || "—"}</td></tr>)}
        </tbody></table></div> : <Empty title="Aucun mouvement" />}
      </section>
      {open && <FormDialog title="Mouvement de stock" fields={fields} onClose={() => setOpen(false)} onSubmit={save}
        initial={open.startsWith("out:") ? { movement_type: "OUT", movement_date: todayKin(), material_name: open.slice(4).split("|")[0], unit: open.slice(4).split("|")[1] } : { movement_type: "IN", movement_date: todayKin() }} />}
    </>
  );
}

/* ─────────── DQE ─────────── */
function DqePanel({ projectId, currency, phaseOptions, budgetTotal, onChange }: { projectId: number; currency: string; phaseOptions: any[]; budgetTotal: number; onChange: () => void }) {
  const { data, reload } = useLoad(() => btp.get(`projects/${projectId}/dqe`), [projectId]);
  const [edit, setEdit] = useState<any | null | false>(false);
  const rows: any[] = data?.items || [];
  const total = rows.reduce((s, r) => s + Number(r.total), 0);
  const byPhase = useMemo(() => { const m = new Map<string, number>(); rows.forEach((r) => m.set(r.phase_name || "Sans phase", (m.get(r.phase_name || "Sans phase") || 0) + Number(r.total))); return [...m.entries()]; }, [rows]);
  const fields: FieldSpec[] = [
    { name: "item_code", label: "Code ouvrage", required: true }, { name: "phase_id", label: "Phase", type: "select", options: phaseOptions },
    { name: "designation", label: "Désignation", required: true, span: 2 }, { name: "unit", label: "Unité", required: true },
    { name: "quantity", label: "Quantité", type: "number", step: "0.001", min: "0.001", required: true },
    { name: "unit_price", label: `Prix unitaire (${currency})`, type: "number", step: "0.01", min: "0", required: true },
  ];
  const save = async (v: Record<string, any>) => {
    const body: any = { item_code: v.item_code, designation: v.designation, unit: v.unit, quantity: Number(v.quantity), unit_price: Number(v.unit_price), phase_id: v.phase_id ? Number(v.phase_id) : null };
    if (edit && edit.id) await btp.patch(`dqe/${edit.id}`, body); else await btp.post("dqe", { ...body, project_id: projectId, currency, phase_id: body.phase_id || undefined });
    reload(); onChange();
  };
  const remove = async (r: any) => { if (!confirmAsk(`Supprimer la ligne ${r.item_code} ?`)) return; try { await btp.del(`dqe/${r.id}`); reload(); onChange(); } catch (e) { window.alert(errMsg(e)); } };
  const nextCode = `OUV-${String(rows.length + 1).padStart(3, "0")}`;
  return (
    <section className="ws2-card">
      <Toolbar><div><h3>Devis quantitatif et estimatif (DQE)</h3><p>Quantités et prix unitaires par ouvrage. Le DQE sert de référence : il ne modifie pas le budget validé.</p></div>
        <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setEdit(null)}>+ Ligne DQE</button></Toolbar>
      {rows.length ? <>
        <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Code</th><th>Ouvrage</th><th>Phase</th><th className="r">Qté</th><th>Unité</th><th className="r">PU</th><th className="r">Total</th><th /></tr></thead><tbody>
          {rows.map((r) => <tr key={r.id}><td>{r.item_code}</td><td><strong>{r.designation}</strong></td><td>{r.phase_name || "—"}</td><td className="r">{num(r.quantity)}</td><td>{r.unit}</td><td className="r">{num(r.unit_price)}</td><td className="r">{num(r.total)}</td>
            <td className="r nowrap"><button className="ws2-link" onClick={() => setEdit(r)}>Modifier</button><button className="ws2-link danger" onClick={() => remove(r)}>Supprimer</button></td></tr>)}
          <tr className="ws2-total"><td colSpan={6}>Total DQE ({currency})</td><td className="r">{num(total)}</td><td /></tr>
        </tbody></table></div>
        <div className="ws2-chips">{byPhase.map(([n, t]) => <span key={n}>{n} : <b>{money(t, currency)}</b></span>)}
          {budgetTotal ? <span>Écart avec le budget : <b className={total - budgetTotal > 0 ? "neg" : ""}>{money(total - budgetTotal, currency)}</b></span> : null}</div>
      </> : <Empty title="Aucune ligne de DQE" hint="Chiffrez les ouvrages du chantier avec quantités et prix unitaires." />}
      {edit !== false && <FormDialog title={edit ? "Modifier la ligne DQE" : "Nouvelle ligne DQE"} fields={fields} onClose={() => setEdit(false)} onSubmit={save}
        initial={edit ? { ...edit, phase_id: edit.phase_id || "" } : { item_code: nextCode, unit: "m³", quantity: 1, unit_price: 0 }} />}
    </section>
  );
}

/* ─────────── Journal de chantier ─────────── */
const LOG_LABEL: Record<string, string> = { JOURNAL: "Journal", INCIDENT: "Incident", OBSERVATION: "Observation", TASK: "Tâche", PHOTO: "Photo", DOCUMENT: "Document" };
const LOG_STATUS: Record<string, string> = { OPEN: "Ouvert", IN_PROGRESS: "En cours", RESOLVED: "Résolu", CLOSED: "Clos" };
function JournalPanel({ projectId, phaseOptions, onChange }: { projectId: number; phaseOptions: any[]; onChange: () => void }) {
  const { data, reload } = useLoad(() => btp.get("site-logs", { project_id: projectId }), [projectId]);
  const [edit, setEdit] = useState<any | null | false>(false);
  const rows: any[] = data?.items || [];
  const fields: FieldSpec[] = [
    { name: "log_type", label: "Type", type: "select", required: true, options: Object.entries(LOG_LABEL).map(([value, label]) => ({ value, label })) },
    { name: "event_date", label: "Date", type: "date", required: true }, { name: "title", label: "Titre", required: true, span: 2 },
    { name: "content", label: "Détail", type: "textarea" }, { name: "status", label: "Statut", type: "select", required: true, options: Object.entries(LOG_STATUS).map(([value, label]) => ({ value, label })) },
    ...(edit && edit.id ? [] : [{ name: "phase_id", label: "Phase", type: "select", options: phaseOptions } as FieldSpec]),
  ];
  const save = async (v: Record<string, any>) => {
    if (edit && edit.id) await btp.patch(`site-logs/${edit.id}`, { log_type: v.log_type, event_date: v.event_date, title: v.title, content: v.content || undefined, status: v.status });
    else await btp.post("site-logs", { project_id: projectId, log_type: v.log_type, event_date: v.event_date, title: v.title, content: v.content || undefined, status: v.status, phase_id: v.phase_id ? Number(v.phase_id) : undefined });
    reload(); onChange();
  };
  const remove = async (r: any) => { if (!confirmAsk("Supprimer cette entrée du journal ?")) return; try { await btp.del(`site-logs/${r.id}`); reload(); onChange(); } catch (e) { window.alert(errMsg(e)); } };
  return (
    <section className="ws2-card">
      <Toolbar><div><h3>Journal de chantier</h3><p>Événements, observations et incidents, du plus récent au plus ancien.</p></div>
        <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setEdit(null)}>+ Nouvelle entrée</button></Toolbar>
      {rows.length ? <ul className="ws2-timeline">
        {rows.map((r) => <li key={r.id} className={r.log_type === "INCIDENT" ? "is-incident" : ""}>
          <div className="ws2-tl-head"><strong>{r.title}</strong><Pill tone={r.log_type === "INCIDENT" ? "red" : "blue"}>{LOG_LABEL[r.log_type] || r.log_type}</Pill><Pill tone={["RESOLVED", "CLOSED"].includes(r.status) ? "green" : "amber"}>{LOG_STATUS[r.status] || r.status}</Pill><span>{fmtDate(r.event_date)}</span></div>
          {r.content ? <p>{r.content}</p> : null}
          <div className="ws2-tl-actions"><button className="ws2-link" onClick={() => setEdit(r)}>Modifier</button><button className="ws2-link danger" onClick={() => remove(r)}>Supprimer</button></div></li>)}
      </ul> : <Empty title="Journal vide" hint="Consignez les événements et incidents du chantier." />}
      {edit !== false && <FormDialog title={edit ? "Modifier l’entrée" : "Nouvelle entrée"} fields={fields} onClose={() => setEdit(false)} onSubmit={save}
        initial={edit ? { ...edit, event_date: String(edit.event_date).slice(0, 10) } : { log_type: "JOURNAL", event_date: todayKin(), status: "OPEN" }} />}
    </section>
  );
}
