import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getBtpDashboard, listBtpProjects } from "../api/btp.api";
import type { BtpProject } from "../types";
import { BtpModulePage } from "../components/BtpUi";
import { Bar, Empty, Pill, errMsg, fmtDate, money, useLoad } from "../components/BtpWorkspaceKit";

const STATUS: Record<string, string> = { DRAFT: "Brouillon", ACTIVE: "Actif", PAUSED: "En pause", COMPLETED: "Terminé", ARCHIVED: "Archivé" };
const statusTone = (s: string) => (s === "ACTIVE" ? "green" : s === "PAUSED" ? "amber" : s === "COMPLETED" ? "blue" : "grey") as any;

function expectedProgress(p: BtpProject) {
  if (!p.start_date || !p.planned_end_date) return undefined;
  const a = new Date(p.start_date).getTime(), b = new Date(p.planned_end_date).getTime();
  if (b <= a) return undefined;
  return Math.max(0, Math.min(100, ((Date.now() - a) / (b - a)) * 100));
}

function ProjectCard({ p }: { p: BtpProject }) {
  const nav = useNavigate();
  const progress = Number(p.progress_percent || 0);
  const exp = expectedProgress(p);
  const late = p.status === "ACTIVE" && exp !== undefined && exp - progress > 5;
  const budget = Number(p.planned_budget || 0), spent = Number(p.spent || 0);
  const usage = budget > 0 ? (spent / budget) * 100 : 0;
  return (
    <article className="ws2-pcard" role="link" tabIndex={0} onClick={() => nav(`/btp/projects/${p.id}`)} onKeyDown={(e) => e.key === "Enter" && nav(`/btp/projects/${p.id}`)}>
      <header><div><small>{p.project_ref}</small><h3>{p.name}</h3></div><Pill tone={statusTone(p.status)}>{STATUS[p.status] || p.status}</Pill></header>
      <p className="ws2-pmeta">{[p.client_name, p.location_label].filter(Boolean).join(" · ") || "Client et lieu non renseignés"}</p>
      <div className="ws2-pblock"><div className="ws2-plabel"><span>Avancement</span><strong>{progress.toFixed(1)} %</strong></div>
        <Bar value={progress} expected={exp} tone={late ? "red" : progress >= 100 ? "green" : "blue"} />
        {late ? <small className="neg">{(exp! - progress).toFixed(0)} pts de retard sur le prévu</small> : null}</div>
      <div className="ws2-pblock"><div className="ws2-plabel"><span>Budget consommé</span><strong>{usage.toFixed(0)} %</strong></div>
        <Bar value={Math.min(usage, 100)} tone={usage > 100 ? "red" : usage > 85 ? "amber" : "green"} />
        <small>{money(spent, p.currency)} / {money(budget, p.currency)}</small></div>
      <footer><span>{p.manager_name || "Sans responsable"}</span><span>{p.planned_end_date ? `Fin ${fmtDate(p.planned_end_date)}` : ""}</span></footer>
    </article>
  );
}

export function BtpProjectsPage() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const { data, error } = useLoad(() => listBtpProjects({ search: search || undefined, status: status || undefined, pageSize: 100 }), [search, status]) as any;
  const rows: BtpProject[] = data?.items || [];
  const chips = useMemo(() => ["", "ACTIVE", "PAUSED", "COMPLETED", "DRAFT"], []);
  return (
    <BtpModulePage title="Chantiers" subtitle="Tous vos chantiers : avancement, budget consommé et échéances en un coup d’œil." activeTab="projects"
      action={<Link className="sales-v21-btn sales-v21-btn-primary" to="/btp/projects/new">+ Nouveau chantier</Link>}>
      <div className="ws2-panel">
        <section className="ws2-card">
          <div className="ws2-toolbar">
            <input className="ws2-search" placeholder="Rechercher un chantier, un client, un lieu…" value={search} onChange={(e) => setSearch(e.target.value)} />
            <div className="ws2-filter">{chips.map((c) => <button key={c || "all"} className={status === c ? "is-active" : ""} onClick={() => setStatus(c)}>{c ? STATUS[c] : "Tous"}</button>)}</div>
          </div>
        </section>
        {error ? <div className="ws2-alert">{errMsg(error)}</div> : null}
        {rows.length ? <div className="ws2-pgrid">{rows.map((p) => <ProjectCard key={p.id} p={p} />)}</div>
          : <section className="ws2-card"><Empty title="Aucun chantier" hint="Créez votre premier chantier ou modifiez les filtres." /><div className="ws2-actions"><Link className="sales-v21-btn sales-v21-btn-primary" to="/btp/projects/new">Créer un chantier</Link></div></section>}
      </div>
    </BtpModulePage>
  );
}

export function BtpDashboardPage() {
  const { data, error } = useLoad(() => getBtpDashboard(), []) as any;
  const d = data;
  const recent: BtpProject[] = d?.recent_projects || [];
  return (
    <BtpModulePage title="Pilotage BTP" subtitle="Vue consolidée de vos chantiers, budgets et dépenses." activeTab="overview"
      action={<Link className="sales-v21-btn sales-v21-btn-primary" to="/btp/projects/new">+ Nouveau chantier</Link>}>
      <div className="ws2-panel">
        {error ? <div className="ws2-alert">{errMsg(error)}</div> : null}
        {d ? <>
          <div className="ws2-kpis">
            <div className="ws2-kpi"><span>Chantiers</span><strong>{d.total}</strong><small>{d.active} actif(s) · {d.paused} en pause · {d.completed} terminé(s)</small></div>
            <div className="ws2-kpi"><span>Avancement moyen</span><strong>{Number(d.progress).toFixed(1)} %</strong><Bar value={Number(d.progress)} /></div>
            <div className="ws2-kpi"><span>À valider</span><strong className={d.pending ? "neg" : ""}>{d.pending ?? 0}</strong><small>dépense(s) en attente d’approbation</small></div>
            <div className="ws2-kpi"><span>Budget prévu</span><strong>{money(d.budget_usd)}</strong><small>chantiers en USD</small></div>
            <div className="ws2-kpi"><span>Dépensé USD</span><strong>{money(d.spent_usd)}</strong>
              <Bar value={d.budget_usd > 0 ? Math.min(100, (Number(d.spent_usd) / Number(d.budget_usd)) * 100) : 0} tone="green" /></div>
            <div className="ws2-kpi"><span>Dépensé CDF</span><strong>{money(d.spent_cdf, "CDF")}</strong></div>
          </div>
          <section className="ws2-card">
            <div className="ws2-toolbar"><div><h3>Chantiers récents</h3><p>Cliquez sur un chantier pour ouvrir sa fiche complète.</p></div><Link className="ws2-link" to="/btp/projects">Voir tous →</Link></div>
            {recent.length ? <div className="ws2-pgrid">{recent.map((p) => <ProjectCard key={p.id} p={p} />)}</div>
              : <Empty title="Aucun chantier" hint="Créez le premier chantier pour commencer le pilotage." />}
          </section>
        </> : !error ? <section className="ws2-card"><Empty title="Chargement…" /></section> : null}
      </div>
    </BtpModulePage>
  );
}
