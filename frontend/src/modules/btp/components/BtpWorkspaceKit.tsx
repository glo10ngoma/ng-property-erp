import { FormEvent, ReactNode, useEffect, useState } from "react";
import { api } from "../../../core/api/axios";

export const money = (value: unknown, currency = "USD") =>
  `${Number(value ?? 0).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
export const num = (value: unknown) => Number(value ?? 0).toLocaleString("fr-FR", { maximumFractionDigits: 3 });
export const fmtDate = (value?: string | null) =>
  value ? new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium" }).format(new Date(`${String(value).slice(0, 10)}T12:00:00`)) : "—";
export const todayKin = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kinshasa", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
export const errMsg = (error: unknown) => {
  const e = error as { response?: { data?: { message?: string | string[] } } };
  const m = e?.response?.data?.message;
  return Array.isArray(m) ? m.join(" ") : m || "Une erreur est survenue.";
};
export const CATEGORY_LABELS: Record<string, string> = {
  MATERIALS: "Matériaux", LABOR: "Main-d’œuvre", SUBCONTRACTING: "Sous-traitance", TRANSPORT: "Transport", EQUIPMENT: "Équipement", OTHER: "Autre",
};
export const categoryOptions = Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label }));

export const btp = {
  get: async <T = any,>(url: string, params?: Record<string, unknown>) => (await api.get<T>(`/btp/${url}`, { params })).data,
  post: async <T = any,>(url: string, body?: unknown) => (await api.post<T>(`/btp/${url}`, body)).data,
  patch: async <T = any,>(url: string, body?: unknown) => (await api.patch<T>(`/btp/${url}`, body)).data,
  del: async <T = any,>(url: string) => (await api.delete<T>(`/btp/${url}`)).data,
};

/** Charge des données et expose reload / erreur. */
export function useLoad<T>(loader: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    loader().then((d) => { if (alive) { setData(d); setError(""); } }).catch((e) => { if (alive) setError(errMsg(e)); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="ws2-overlay" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`ws2-modal${wide ? " is-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="ws2-modal-head"><h3>{title}</h3><button type="button" className="ws2-x" onClick={onClose} aria-label="Fermer">×</button></div>
        {children}
      </div>
    </div>
  );
}

export type FieldSpec = {
  name: string; label: string; type?: "text" | "number" | "date" | "select" | "textarea"; required?: boolean;
  options?: { value: string | number; label: string }[]; step?: string; min?: string; max?: string; span?: 2; placeholder?: string;
};

/** Formulaire générique dans une fenêtre modale. */
export function FormDialog({ title, fields, initial, submitLabel = "Enregistrer", onSubmit, onClose }: {
  title: string; fields: FieldSpec[]; initial: Record<string, any>; submitLabel?: string;
  onSubmit: (values: Record<string, any>) => Promise<unknown>; onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, any>>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError("");
    try { await onSubmit(values); onClose(); } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={title} onClose={onClose}>
      <form className="ws2-form" onSubmit={submit}>
        {error ? <div className="ws2-alert">{error}</div> : null}
        <div className="ws2-grid">
          {fields.map((f) => (
            <label key={f.name} className={f.span === 2 || f.type === "textarea" ? "span2" : ""}>
              <span>{f.label}{f.required ? " *" : ""}</span>
              {f.type === "select" ? (
                <select required={f.required} value={values[f.name] ?? ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}>
                  {!f.required && <option value="">—</option>}
                  {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              ) : f.type === "textarea" ? (
                <textarea rows={3} required={f.required} value={values[f.name] ?? ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
              ) : (
                <input type={f.type ?? "text"} required={f.required} step={f.step} min={f.min} max={f.max} placeholder={f.placeholder}
                  value={values[f.name] ?? ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
              )}
            </label>
          ))}
        </div>
        <div className="ws2-actions">
          <button type="button" className="sales-v21-btn" onClick={onClose}>Annuler</button>
          <button className="sales-v21-btn sales-v21-btn-primary" disabled={busy}>{busy ? "Enregistrement…" : submitLabel}</button>
        </div>
      </form>
    </Modal>
  );
}

export function Bar({ value, tone = "blue", expected }: { value: number; tone?: "blue" | "green" | "red" | "amber"; expected?: number }) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  return (
    <div className="ws2-bar" title={`${v.toFixed(0)} %`}>
      <i className={`is-${tone}`} style={{ width: `${v}%` }} />
      {expected !== undefined ? <b style={{ left: `${Math.max(0, Math.min(100, expected))}%` }} /> : null}
    </div>
  );
}

export function Pill({ tone, children }: { tone: "green" | "amber" | "red" | "blue" | "grey"; children: ReactNode }) {
  return <span className={`ws2-pill is-${tone}`}>{children}</span>;
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return <div className="ws2-empty"><strong>{title}</strong>{hint ? <span>{hint}</span> : null}</div>;
}

export function Toolbar({ children }: { children: ReactNode }) { return <div className="ws2-toolbar">{children}</div>; }

export function confirmAsk(message: string) { return window.confirm(message); }
