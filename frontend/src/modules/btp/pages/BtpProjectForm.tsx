import { FormEvent, ReactNode, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { createBtpProject, getBtpProject, updateBtpProject } from "../api/btp.api";
import { BtpModulePage } from "../components/BtpUi";
import { Pill, btp, errMsg, fmtDate, money } from "../components/BtpWorkspaceKit";

const STATUS: Record<string, string> = { DRAFT: "Brouillon", ACTIVE: "Actif", PAUSED: "En pause", COMPLETED: "Terminé", ARCHIVED: "Archivé" };
const statusTone = (s: string) => (s === "ACTIVE" ? "green" : s === "PAUSED" ? "amber" : s === "COMPLETED" ? "blue" : "grey") as any;

type Form = {
  project_ref: string; name: string; client_name: string; location_label: string; description: string; status: string;
  start_date: string; planned_end_date: string; manager_name: string; planned_budget: string; currency: string; progress_percent: string;
};
const empty: Form = { project_ref: "", name: "", client_name: "", location_label: "", description: "", status: "DRAFT", start_date: "", planned_end_date: "", manager_name: "", planned_budget: "0", currency: "USD", progress_percent: "0" };

function Field({ label, hint, span, children }: { label: string; hint?: string; span?: boolean; children: ReactNode }) {
  return <label className={span ? "span2" : undefined}><span>{label}</span>{children}{hint ? <small className="ws2-hint">{hint}</small> : null}</label>;
}

export function BtpProjectFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [form, setForm] = useState<Form>(empty);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!id) return;
    getBtpProject(Number(id)).then((p) => setForm({
      project_ref: p.project_ref, name: p.name, client_name: p.client_name || "", location_label: p.location_label || "", description: p.description || "",
      status: p.status, start_date: p.start_date?.slice(0, 10) || "", planned_end_date: p.planned_end_date?.slice(0, 10) || "", manager_name: p.manager_name || "",
      planned_budget: String(p.planned_budget || 0), currency: p.currency || "USD", progress_percent: String(p.progress_percent || 0),
    })).catch((e) => setError(errMsg(e)));
  }, [id]);
  const [nextRef, setNextRef] = useState("");
  useEffect(() => {
    if (id) return;
    btp.get("projects/next-ref").then((r: any) => setNextRef(r?.project_ref || "")).catch(() => setNextRef(""));
  }, [id]);
  const set = (key: keyof Form) => (e: any) => setForm({ ...form, [key]: e.target.value });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if ((id && !form.project_ref.trim()) || !form.name.trim()) { setError("La référence et le nom du chantier sont obligatoires."); return; }
    setBusy(true); setError("");
    try {
      const payload = {
        ...form,
        project_ref: id ? form.project_ref : undefined,
        client_name: form.client_name || undefined, location_label: form.location_label || undefined, description: form.description || undefined,
        start_date: form.start_date || undefined, planned_end_date: form.planned_end_date || undefined, manager_name: form.manager_name || undefined,
        planned_budget: Number(form.planned_budget || 0), progress_percent: Number(form.progress_percent || 0),
      };
      const saved = id ? await updateBtpProject(Number(id), payload) : await createBtpProject(payload);
      navigate(`/btp/projects/${saved.id}`);
    } catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };

  const days = form.start_date && form.planned_end_date ? Math.round((new Date(form.planned_end_date).getTime() - new Date(form.start_date).getTime()) / 86400000) : null;
  const badDates = days !== null && days < 0;

  return (
    <BtpModulePage title={id ? "Modifier le chantier" : "Nouveau chantier"} subtitle="Identification, calendrier et budget. Phases, DQE et planning se renseignent ensuite dans la fiche du chantier." activeTab="projects">
      <form className="ws2-formpage" onSubmit={submit}>
        <div className="ws2-formcol">
          <section className="ws2-card ws2-form">
            <div><h3>Identification</h3><p>Ces informations apparaissent dans les listes, la fiche et les rapports.</p></div>
            <div className="ws2-grid">
              {id
                ? <Field label="Référence *" hint="Code unique du chantier."><input required value={form.project_ref} onChange={set("project_ref")} /></Field>
                : <Field label="Référence" hint="Attribuée automatiquement à l’enregistrement."><input readOnly disabled value={nextRef || "Automatique"} /></Field>}
              <Field label="Statut"><select value={form.status} onChange={set("status")}>{Object.entries(STATUS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
              <Field label="Nom du chantier *" span><input required value={form.name} onChange={set("name")} placeholder="Ex. Construction immeuble R+4 – Gombe" /></Field>
              <Field label="Client"><input value={form.client_name} onChange={set("client_name")} /></Field>
              <Field label="Localisation"><input value={form.location_label} onChange={set("location_label")} placeholder="Commune, ville" /></Field>
              <Field label="Responsable de chantier" span><input value={form.manager_name} onChange={set("manager_name")} /></Field>
              <Field label="Description" span><textarea rows={4} value={form.description} onChange={set("description")} placeholder="Nature des travaux, périmètre, contraintes…" /></Field>
            </div>
          </section>
          <section className="ws2-card ws2-form">
            <div><h3>Calendrier et budget</h3><p>Le budget prévu sert de référence au suivi des dépenses et des achats.</p></div>
            <div className="ws2-grid">
              <Field label="Date de début"><input type="date" value={form.start_date} onChange={set("start_date")} /></Field>
              <Field label="Fin prévue"><input type="date" value={form.planned_end_date} min={form.start_date || undefined} onChange={set("planned_end_date")} /></Field>
              <Field label="Budget prévu"><input type="number" min="0" step="0.01" value={form.planned_budget} onChange={set("planned_budget")} /></Field>
              <Field label="Devise"><select value={form.currency} onChange={set("currency")}><option>USD</option><option>CDF</option></select></Field>
              {id ? <Field label="Avancement (%)" hint="Recalculé automatiquement si le chantier a un planning."><input type="number" min="0" max="100" step="0.01" value={form.progress_percent} onChange={set("progress_percent")} /></Field> : null}
            </div>
            {badDates ? <div className="ws2-alert">La date de fin est antérieure à la date de début.</div> : null}
          </section>
        </div>

        <aside className="ws2-formside">
          <section className="ws2-card">
            <h3>Récapitulatif</h3>
            <div className="ws2-sumhead"><strong>{form.name || "Nom du chantier"}</strong><small>{(id ? form.project_ref : nextRef) || "Référence automatique"}</small></div>
            <dl className="ws2-dl one">
              <div><dt>Statut</dt><dd><Pill tone={statusTone(form.status)}>{STATUS[form.status]}</Pill></dd></div>
              <div><dt>Client</dt><dd>{form.client_name || "—"}</dd></div>
              <div><dt>Lieu</dt><dd>{form.location_label || "—"}</dd></div>
              <div><dt>Période</dt><dd>{form.start_date ? fmtDate(form.start_date) : "—"} → {form.planned_end_date ? fmtDate(form.planned_end_date) : "—"}{days !== null && !badDates ? <small className="ws2-sub"> {days} jour(s)</small> : null}</dd></div>
              <div><dt>Budget prévu</dt><dd><strong>{money(Number(form.planned_budget || 0), form.currency)}</strong></dd></div>
            </dl>
            {error ? <div className="ws2-alert">{error}</div> : null}
            <div className="ws2-actions ws2-stack">
              <button className="sales-v21-btn sales-v21-btn-primary" disabled={busy || badDates}>{busy ? "Enregistrement…" : id ? "Enregistrer les modifications" : "Créer le chantier"}</button>
              <Link className="sales-v21-btn" to={id ? `/btp/projects/${id}` : "/btp/projects"}>Annuler</Link>
            </div>
          </section>
        </aside>
      </form>
    </BtpModulePage>
  );
}
