import { useMemo, useState } from "react";
import { Bar, Empty, FormDialog, Pill, Toolbar, btp, confirmAsk, errMsg, fmtDate, todayKin, useLoad, type FieldSpec } from "../components/BtpWorkspaceKit";

const STATUS_LABEL: Record<string, string> = { NOT_STARTED: "À démarrer", IN_PROGRESS: "En cours", BLOCKED: "Bloquée", COMPLETED: "Terminée" };
const DAY = 86400000;
const toUtc = (d: string) => { const [y, m, dd] = String(d).slice(0, 10).split("-").map(Number); return Date.UTC(y, m - 1, dd); };
const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const ROW = 36;
const LABEL_W = 250;

export function PlanningPanel({ projectId, phaseOptions, onChange }: { projectId: number; phaseOptions: any[]; onChange: () => void }) {
  const { data, reload } = useLoad(() => btp.get(`projects/${projectId}/schedule`), [projectId]);
  const [edit, setEdit] = useState<any | null | false>(false);
  const tasks: any[] = data?.items || [];
  const today = todayKin();
  const todayMs = toUtc(today);

  const view = useMemo(() => {
    if (!tasks.length) return null;
    const starts = tasks.map((t) => toUtc(t.start_date)), ends = tasks.map((t) => toUtc(t.end_date));
    const min = Math.min(...starts, todayMs) - 3 * DAY, max = Math.max(...ends, todayMs) + 5 * DAY;
    const days = Math.round((max - min) / DAY) + 1;
    const dayW = days <= 60 ? 22 : days <= 120 ? 14 : days <= 240 ? 8 : 5;
    const months: { label: string; left: number; width: number }[] = [];
    for (let t = min; t <= max; ) {
      const d = new Date(t); const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      const end = Math.min(nextMonth, max + DAY);
      months.push({ label: `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`, left: ((t - min) / DAY) * dayW, width: ((end - t) / DAY) * dayW });
      t = nextMonth;
    }
    return { min, days, dayW, width: days * dayW, months };
  }, [tasks, todayMs]);

  const stateOf = (t: any) => (t.status === "COMPLETED" ? "done" : t.status === "BLOCKED" ? "blocked" : toUtc(t.end_date) < todayMs ? "late" : t.status === "IN_PROGRESS" ? "active" : "todo");
  const late = tasks.filter((t) => stateOf(t) === "late").length;
  const idx = new Map(tasks.map((t, i) => [Number(t.id), i]));

  const fields: FieldSpec[] = [
    { name: "task_code", label: "Code", required: true }, { name: "phase_id", label: "Phase", type: "select", options: phaseOptions },
    { name: "title", label: "Tâche", required: true, span: 2 }, { name: "assignee", label: "Responsable" },
    { name: "status", label: "Statut", type: "select", required: true, options: Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label })) },
    { name: "start_date", label: "Début", type: "date", required: true }, { name: "end_date", label: "Fin", type: "date", required: true },
    { name: "progress_percent", label: "Avancement (%)", type: "number", min: "0", max: "100", step: "1" },
    { name: "predecessor_id", label: "Commence après la fin de", type: "select", options: tasks.filter((t) => !edit || t.id !== edit.id).map((t) => ({ value: t.id, label: `${t.task_code} · ${t.title}` })) },
  ];
  const save = async (v: Record<string, any>) => {
    const body: any = { task_code: v.task_code, title: v.title, assignee: v.assignee || null, start_date: v.start_date, end_date: v.end_date, status: v.status, progress_percent: Number(v.progress_percent || 0), phase_id: v.phase_id ? Number(v.phase_id) : null, predecessor_id: v.predecessor_id ? Number(v.predecessor_id) : null };
    let res: any;
    if (edit && edit.id) res = await btp.patch(`schedule/${edit.id}`, body);
    else res = await btp.post("schedule", { ...body, project_id: projectId, assignee: body.assignee || undefined, phase_id: body.phase_id || undefined, predecessor_id: body.predecessor_id || undefined });
    reload(); onChange();
    if (res?.conflicts?.length) window.alert(`Attention : ${res.conflicts.join(", ")} commence(nt) avant la nouvelle fin de cette tâche. Ajustez leurs dates.`);
  };
  const remove = async (t: any) => {
    if (!confirmAsk(`Supprimer la tâche ${t.task_code} ?`)) return;
    try { await btp.del(`schedule/${t.id}`); reload(); onChange(); } catch (e) { window.alert(errMsg(e)); }
  };

  return (
    <section className="ws2-card">
      <Toolbar><div><h3>Planning (Gantt)</h3><p>Cliquez sur une barre pour modifier la tâche. L’avancement des phases et du chantier se recalcule depuis les tâches.</p></div>
        <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setEdit(null)}>+ Nouvelle tâche</button></Toolbar>
      {view ? <>
        <div className="ws2-chips">
          <span>{tasks.length} tâche(s)</span><span>Terminées : <b>{tasks.filter((t) => t.status === "COMPLETED").length}</b></span>
          <span>En retard : <b className={late ? "neg" : ""}>{late}</b></span><span>Bloquées : <b>{tasks.filter((t) => t.status === "BLOCKED").length}</b></span>
        </div>
        <div className="ws2-gantt" style={{ ["--label-w" as any]: `${LABEL_W}px` }}>
          <div className="ws2-g-labels">
            <div className="ws2-g-corner" style={{ height: 52 }}>Tâche</div>
            {tasks.map((t) => (
              <button key={t.id} className="ws2-g-label" style={{ height: ROW }} onClick={() => setEdit(t)} title={t.title}>
                <b>{t.task_code}</b><span>{t.title}</span>
              </button>
            ))}
          </div>
          <div className="ws2-g-scroll">
            <div className="ws2-g-canvas" style={{ width: view.width, height: 52 + tasks.length * ROW }}>
              <div className="ws2-g-months">{view.months.map((m) => <div key={m.label + m.left} style={{ left: m.left, width: m.width }}>{m.label}</div>)}</div>
              {Array.from({ length: view.days }, (_, i) => { const t = view.min + i * DAY; const dow = new Date(t).getUTCDay(); const d = new Date(t).getUTCDate();
                return view.dayW >= 14 || d === 1 || d === 15 ? <div key={i} className={`ws2-g-day${dow === 0 || dow === 6 ? " we" : ""}`} style={{ left: i * view.dayW, width: view.dayW }}>{view.dayW >= 14 || d === 1 || d === 15 ? d : ""}</div> : null; })}
              {tasks.map((t, i) => <div key={t.id} className={`ws2-g-row${i % 2 ? " alt" : ""}`} style={{ top: 52 + i * ROW, height: ROW }} />)}
              <div className="ws2-g-today" style={{ left: ((todayMs - view.min) / DAY) * view.dayW + view.dayW / 2, top: 28 }} title={`Aujourd’hui ${fmtDate(today)}`} />
              <svg className="ws2-g-deps" width={view.width} height={52 + tasks.length * ROW}>
                {tasks.filter((t) => t.predecessor_id && idx.has(Number(t.predecessor_id))).map((t) => {
                  const p = tasks[idx.get(Number(t.predecessor_id))!];
                  const x1 = ((toUtc(p.end_date) - view.min) / DAY + 1) * view.dayW, y1 = 52 + idx.get(Number(p.id))! * ROW + ROW / 2;
                  const x2 = ((toUtc(t.start_date) - view.min) / DAY) * view.dayW, y2 = 52 + idx.get(Number(t.id))! * ROW + ROW / 2;
                  const mid = Math.max(x1 + 6, Math.min(x2 - 6, x1 + 10));
                  return <g key={t.id}><path d={`M${x1},${y1} H${mid} V${y2} H${x2 - 1}`} /><polygon points={`${x2},${y2} ${x2 - 5},${y2 - 3} ${x2 - 5},${y2 + 3}`} /></g>;
                })}
              </svg>
              {tasks.map((t, i) => {
                const left = ((toUtc(t.start_date) - view.min) / DAY) * view.dayW, w = ((toUtc(t.end_date) - toUtc(t.start_date)) / DAY + 1) * view.dayW;
                return (
                  <button key={t.id} className={`ws2-g-bar is-${stateOf(t)}`} style={{ left, width: Math.max(w, 6), top: 52 + i * ROW + 7, height: ROW - 14 }} onClick={() => setEdit(t)}
                    title={`${t.task_code} · ${t.title}\n${fmtDate(t.start_date)} → ${fmtDate(t.end_date)}\n${Number(t.progress_percent).toFixed(0)} %`}>
                    <i style={{ width: `${Math.min(100, Number(t.progress_percent))}%` }} />
                    {w > 70 ? <span>{Number(t.progress_percent).toFixed(0)} %</span> : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <div className="ws2-legend"><span><i className="is-todo" />À démarrer</span><span><i className="is-active" />En cours</span><span><i className="is-done" />Terminée</span><span><i className="is-late" />En retard</span><span><i className="is-blocked" />Bloquée</span><span className="today">| Aujourd’hui</span></div>
        <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Code</th><th>Tâche</th><th>Phase</th><th>Responsable</th><th>Début</th><th>Fin</th><th>Statut</th><th>Avancement</th><th /></tr></thead><tbody>
          {tasks.map((t) => <tr key={t.id}><td>{t.task_code}</td><td><strong>{t.title}</strong>{t.predecessor_id && idx.has(Number(t.predecessor_id)) ? <small className="ws2-sub">après {tasks[idx.get(Number(t.predecessor_id))!].task_code}</small> : null}</td><td>{t.phase_name || "—"}</td><td>{t.assignee || "—"}</td><td>{fmtDate(t.start_date)}</td><td>{fmtDate(t.end_date)}</td>
            <td><Pill tone={stateOf(t) === "done" ? "green" : stateOf(t) === "late" || stateOf(t) === "blocked" ? "red" : stateOf(t) === "active" ? "blue" : "grey"}>{stateOf(t) === "late" ? "En retard" : STATUS_LABEL[t.status]}</Pill></td>
            <td><div className="ws2-inline-bar"><Bar value={t.progress_percent} tone={stateOf(t) === "late" ? "red" : "blue"} /><span>{Number(t.progress_percent).toFixed(0)} %</span></div></td>
            <td className="r nowrap"><button className="ws2-link" onClick={() => setEdit(t)}>Modifier</button><button className="ws2-link danger" onClick={() => remove(t)}>Supprimer</button></td></tr>)}
        </tbody></table></div>
      </> : <Empty title="Aucune tâche planifiée" hint="Ajoutez des tâches avec leurs dates pour afficher le diagramme de Gantt." />}
      {edit !== false && (
        <FormDialog title={edit ? `Modifier ${edit.task_code}` : "Nouvelle tâche"} fields={fields} onClose={() => setEdit(false)} onSubmit={save}
          initial={edit ? { ...edit, start_date: String(edit.start_date).slice(0, 10), end_date: String(edit.end_date).slice(0, 10), phase_id: edit.phase_id || "", predecessor_id: edit.predecessor_id || "", assignee: edit.assignee || "" }
            : { task_code: `T${String(tasks.length + 1).padStart(2, "0")}`, status: "NOT_STARTED", progress_percent: 0, start_date: today, end_date: today }} />
      )}
    </section>
  );
}
