import { FormEvent, useState } from "react";
import { useAuth } from "../../../core/auth/AuthContext";
import { Empty, FormDialog, Modal, Pill, Toolbar, btp, categoryOptions, confirmAsk, errMsg, fmtDate, money, num, todayKin, useLoad, CATEGORY_LABELS, type FieldSpec } from "../components/BtpWorkspaceKit";

export const PURCHASE_STATUS: Record<string, string> = { DRAFT: "Brouillon", PENDING: "À approuver", APPROVED: "Approuvée", ORDERED: "Commandée", PARTIAL: "Reçue partiellement", RECEIVED: "Reçue", CANCELLED: "Annulée" };
const tone = (s: string) => (s === "RECEIVED" ? "green" : s === "ORDERED" || s === "PARTIAL" ? "blue" : s === "PENDING" ? "amber" : s === "CANCELLED" ? "red" : s === "APPROVED" ? "blue" : "grey") as any;
type Item = { material_name: string; unit: string; quantity: string | number; unit_price: string | number };

/** Achats : demande → approbation → commande → réception (alimente le stock du chantier). */
export function PurchasesPanel({ projectId, currency, phaseOptions, onChange }: { projectId?: number; currency?: string; phaseOptions: any[]; onChange?: () => void }) {
  const { can } = useAuth() as any;
  const list = useLoad(() => btp.get("purchases", projectId ? { project_id: projectId } : {}), [projectId]);
  const projects = useLoad(() => (projectId ? Promise.resolve(null) : btp.get("projects", { pageSize: 100 })), [projectId]);
  const suppliers = useLoad(() => btp.get("suppliers"), []);
  const [form, setForm] = useState<any | null | false>(false);
  const [detail, setDetail] = useState<any | null>(null);
  const [receive, setReceive] = useState<any | null>(null);
  const rows: any[] = list.data?.items || [];
  const refresh = () => { list.reload(); suppliers.reload(); onChange?.(); };
  const open = async (id: number) => { try { setDetail(await btp.get(`purchases/${id}`)); } catch (e) { window.alert(errMsg(e)); } };
  const act = async (id: number, action: string, confirmText?: string) => {
    if (confirmText && !confirmAsk(confirmText)) return;
    try { if (action === "approve") await btp.post(`purchases/${id}/approve`); else await btp.post(`purchases/${id}/transition`, { action }); refresh(); setDetail(null); } catch (e) { window.alert(errMsg(e)); }
  };
  const remove = async (id: number) => { if (!confirmAsk("Supprimer cette demande ?")) return; try { await btp.del(`purchases/${id}`); refresh(); setDetail(null); } catch (e) { window.alert(errMsg(e)); } };
  const canApprove = !can || can("btp.expenses.approve");
  const canStock = !can || can("btp.stock.manage");

  const Actions = ({ p }: { p: any }) => (
    <>
      {p.status === "DRAFT" && <><button className="ws2-link" onClick={async () => setForm(await btp.get(`purchases/${p.id}`))}>Modifier</button><button className="ws2-link" onClick={() => act(p.id, "submit")}>Soumettre</button><button className="ws2-link danger" onClick={() => remove(p.id)}>Supprimer</button></>}
      {p.status === "PENDING" && <>{canApprove && <button className="ws2-link" onClick={() => act(p.id, "approve")}>Approuver</button>}<button className="ws2-link" onClick={() => act(p.id, "reopen")}>Rouvrir</button><button className="ws2-link danger" onClick={() => act(p.id, "cancel", "Annuler cette demande ?")}>Annuler</button></>}
      {p.status === "APPROVED" && <><button className="ws2-link" onClick={() => act(p.id, "order")}>Passer commande</button><button className="ws2-link danger" onClick={() => act(p.id, "cancel", "Annuler cette demande ?")}>Annuler</button></>}
      {["ORDERED", "PARTIAL"].includes(p.status) && <>{canStock && <button className="ws2-link" onClick={async () => setReceive(await btp.get(`purchases/${p.id}`))}>Réceptionner</button>}{p.status === "ORDERED" && <button className="ws2-link danger" onClick={() => act(p.id, "cancel", "Annuler cette commande ?")}>Annuler</button>}</>}
      {p.status === "CANCELLED" && <><button className="ws2-link" onClick={() => act(p.id, "reopen")}>Rouvrir</button><button className="ws2-link danger" onClick={() => remove(p.id)}>Supprimer</button></>}
    </>
  );

  return (
    <section className="ws2-card">
      <Toolbar><div><h3>{projectId ? "Achats du chantier" : "Achats et fournisseurs"}</h3><p>Demande d’achat → approbation → commande → réception. La réception met à jour le stock du chantier et l’engagé du budget.</p></div>
        <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setForm(null)}>+ Demande d’achat</button></Toolbar>
      {rows.length ? <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Référence</th>{!projectId && <th>Chantier</th>}<th>Objet</th><th>Fournisseur</th><th>Date</th><th className="r">Montant</th><th>Statut</th><th /></tr></thead><tbody>
        {rows.map((p) => <tr key={p.id}><td><button className="ws2-link strong" onClick={() => open(p.id)}>{p.reference}</button></td>{!projectId && <td>{p.project_name}</td>}<td><strong>{p.description}</strong><small className="ws2-sub">{CATEGORY_LABELS[p.category] || p.category}</small></td>
          <td>{p.supplier_name || "—"}</td><td>{fmtDate(p.document_date)}</td><td className="r">{num(p.amount)} {p.currency}</td><td><Pill tone={tone(p.status)}>{PURCHASE_STATUS[p.status] || p.status}</Pill></td>
          <td className="r nowrap"><Actions p={p} /></td></tr>)}
      </tbody></table></div> : <Empty title="Aucun achat" hint="Créez une demande d’achat avec ses articles." />}

      {form !== false && <PurchaseForm initial={form} projectId={projectId} projects={projects.data?.items || []} currency={currency} phaseOptions={phaseOptions} suppliers={suppliers.data?.items || []}
        onSupplier={suppliers.reload} onClose={() => setForm(false)} onSaved={refresh} />}
      {detail && <Modal title={`Achat ${detail.reference}`} onClose={() => setDetail(null)} wide>
        <div className="ws2-detail">
          <div className="ws2-dl"><div><dt>Statut</dt><dd><Pill tone={tone(detail.status)}>{PURCHASE_STATUS[detail.status]}</Pill></dd></div><div><dt>Fournisseur</dt><dd>{detail.supplier_name || "—"}</dd></div>
            <div><dt>Date</dt><dd>{fmtDate(detail.document_date)}</dd></div><div><dt>Livraison prévue</dt><dd>{fmtDate(detail.expected_date)}</dd></div><div className="span2"><dt>Objet</dt><dd>{detail.description}</dd></div></div>
          <table className="ws2-table"><thead><tr><th>Article</th><th className="r">Quantité</th><th className="r">Reçu</th><th className="r">PU</th><th className="r">Total</th></tr></thead><tbody>
            {detail.items.map((i: any) => <tr key={i.id}><td>{i.material_name}</td><td className="r">{num(i.quantity)} {i.unit}</td><td className="r">{num(i.received_quantity)}</td><td className="r">{num(i.unit_price)}</td><td className="r">{num(i.total)}</td></tr>)}
            {!detail.items.length && <tr><td colSpan={5}>Achat enregistré sans détail d’articles.</td></tr>}
            <tr className="ws2-total"><td colSpan={4}>Total ({detail.currency})</td><td className="r">{num(detail.amount)}</td></tr></tbody></table>
          <div className="ws2-actions"><Actions p={detail} /></div>
        </div></Modal>}
      {receive && <ReceiveDialog purchase={receive} onClose={() => setReceive(null)} onDone={() => { setReceive(null); refresh(); }} />}
    </section>
  );
}

function PurchaseForm({ initial, projectId, projects, currency, phaseOptions, suppliers, onSupplier, onClose, onSaved }: any) {
  const editing = initial && initial.id;
  const [head, setHead] = useState<any>(editing ? { ...initial, document_date: String(initial.document_date).slice(0, 10), expected_date: initial.expected_date ? String(initial.expected_date).slice(0, 10) : "", phase_id: initial.phase_id || "", supplier_id: initial.supplier_id || "" } : { project_id: projectId || "", category: "MATERIALS", description: "", document_date: todayKin(), expected_date: "", supplier_id: "", phase_id: "" });
  const [items, setItems] = useState<Item[]>(editing ? initial.items.map((i: any) => ({ material_name: i.material_name, unit: i.unit, quantity: i.quantity, unit_price: i.unit_price })) : [{ material_name: "", unit: "", quantity: 1, unit_price: 0 }]);
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const total = items.reduce((s, i) => s + Number(i.quantity || 0) * Number(i.unit_price || 0), 0);
  const cur = currency || projects.find((p: any) => String(p.id) === String(head.project_id))?.currency || "USD";
  const setItem = (k: number, patch: Partial<Item>) => setItems(items.map((it, i) => (i === k ? { ...it, ...patch } : it)));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError("");
    const payloadItems = items.filter((i) => i.material_name.trim()).map((i) => ({ material_name: i.material_name, unit: i.unit || "u", quantity: Number(i.quantity), unit_price: Number(i.unit_price || 0) }));
    try {
      if (editing) await btp.patch(`purchases/${initial.id}`, { description: head.description, category: head.category, document_date: head.document_date, expected_date: head.expected_date || undefined, supplier_id: head.supplier_id ? Number(head.supplier_id) : undefined, phase_id: head.phase_id ? Number(head.phase_id) : undefined, items: payloadItems });
      else await btp.post("purchase-requests", { project_id: Number(head.project_id), description: head.description, category: head.category, document_date: head.document_date, expected_date: head.expected_date || undefined, supplier_id: head.supplier_id ? Number(head.supplier_id) : undefined, phase_id: head.phase_id ? Number(head.phase_id) : undefined, reference: head.reference || undefined, items: payloadItems });
      onSaved(); onClose();
    } catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };
  const supplierFields: FieldSpec[] = [{ name: "name", label: "Nom", required: true, span: 2 }, { name: "contact_name", label: "Contact" }, { name: "phone", label: "Téléphone" }, { name: "email", label: "E-mail" }];
  return (
    <Modal title={editing ? `Modifier ${initial.reference}` : "Nouvelle demande d’achat"} onClose={onClose} wide>
      <form className="ws2-form" onSubmit={submit}>
        {error ? <div className="ws2-alert">{error}</div> : null}
        <div className="ws2-grid">
          {!projectId && !editing && <label><span>Chantier *</span><select required value={head.project_id} onChange={(e) => setHead({ ...head, project_id: e.target.value })}><option value="">Choisir</option>{projects.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
          <label className="span2"><span>Objet *</span><input required value={head.description} onChange={(e) => setHead({ ...head, description: e.target.value })} /></label>
          <label><span>Catégorie</span><select value={head.category} onChange={(e) => setHead({ ...head, category: e.target.value })}>{categoryOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
          <label><span>Fournisseur</span><div className="ws2-row"><select value={head.supplier_id} onChange={(e) => setHead({ ...head, supplier_id: e.target.value })}><option value="">—</option>{suppliers.filter((s: any) => s.status === "ACTIVE" || String(s.id) === String(head.supplier_id)).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select><button type="button" className="sales-v21-btn" onClick={() => setSupplierOpen(true)}>+</button></div></label>
          <label><span>Date *</span><input type="date" required value={head.document_date} onChange={(e) => setHead({ ...head, document_date: e.target.value })} /></label>
          <label><span>Livraison prévue</span><input type="date" value={head.expected_date} onChange={(e) => setHead({ ...head, expected_date: e.target.value })} /></label>
          {phaseOptions.length > 0 && <label><span>Phase</span><select value={head.phase_id} onChange={(e) => setHead({ ...head, phase_id: e.target.value })}><option value="">—</option>{phaseOptions.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>}
        </div>
        <h4 className="ws2-h4">Articles</h4>
        <div className="ws2-items">
          {items.map((it, k) => (
            <div key={k} className="ws2-item-row">
              <input placeholder="Matériau / article" required={k === 0} value={it.material_name} onChange={(e) => setItem(k, { material_name: e.target.value })} />
              <input placeholder="Unité" value={it.unit} onChange={(e) => setItem(k, { unit: e.target.value })} />
              <input type="number" step="0.001" min="0.001" placeholder="Qté" value={it.quantity} onChange={(e) => setItem(k, { quantity: e.target.value })} />
              <input type="number" step="0.01" min="0" placeholder="PU" value={it.unit_price} onChange={(e) => setItem(k, { unit_price: e.target.value })} />
              <span className="ws2-item-total">{num(Number(it.quantity || 0) * Number(it.unit_price || 0))}</span>
              <button type="button" className="ws2-x" disabled={items.length === 1} onClick={() => setItems(items.filter((_, i) => i !== k))} aria-label="Retirer">×</button>
            </div>
          ))}
          <button type="button" className="ws2-link" onClick={() => setItems([...items, { material_name: "", unit: "", quantity: 1, unit_price: 0 }])}>+ Ajouter un article</button>
        </div>
        <div className="ws2-sum">Total : <strong>{money(total, cur)}</strong></div>
        <div className="ws2-actions"><button type="button" className="sales-v21-btn" onClick={onClose}>Annuler</button><button className="sales-v21-btn sales-v21-btn-primary" disabled={busy}>{busy ? "Enregistrement…" : "Enregistrer"}</button></div>
      </form>
      {supplierOpen && <FormDialog title="Nouveau fournisseur" fields={supplierFields} initial={{}} onClose={() => setSupplierOpen(false)} onSubmit={async (v) => { const s = await btp.post("suppliers", { name: v.name, contact_name: v.contact_name || undefined, phone: v.phone || undefined, email: v.email || undefined }); onSupplier(); setHead((h: any) => ({ ...h, supplier_id: s.id })); }} />}
    </Modal>
  );
}

function ReceiveDialog({ purchase, onClose, onDone }: { purchase: any; onClose: () => void; onDone: () => void }) {
  const [date, setDate] = useState(todayKin());
  const [qty, setQty] = useState<Record<number, string>>(() => Object.fromEntries(purchase.items.map((i: any) => [i.id, String(Math.max(0, i.quantity - i.received_quantity))])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError("");
    try { await btp.post(`purchases/${purchase.id}/receive`, { receipt_date: date, lines: purchase.items.map((i: any) => ({ item_id: i.id, quantity: Number(qty[i.id] || 0) })).filter((l: any) => l.quantity > 0) }); onDone(); }
    catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Réception ${purchase.reference}`} onClose={onClose} wide>
      <form className="ws2-form" onSubmit={submit}>
        {error ? <div className="ws2-alert">{error}</div> : null}
        <label><span>Date de réception</span><input type="date" required value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <table className="ws2-table"><thead><tr><th>Article</th><th className="r">Commandé</th><th className="r">Déjà reçu</th><th className="r">Reçu maintenant</th></tr></thead><tbody>
          {purchase.items.map((i: any) => <tr key={i.id}><td>{i.material_name}</td><td className="r">{num(i.quantity)} {i.unit}</td><td className="r">{num(i.received_quantity)}</td>
            <td className="r"><input className="ws2-qty" type="number" min="0" step="0.001" max={i.quantity - i.received_quantity} value={qty[i.id] ?? ""} onChange={(e) => setQty({ ...qty, [i.id]: e.target.value })} /></td></tr>)}
        </tbody></table>
        <p className="ws2-hint">Les quantités reçues sont ajoutées au stock du chantier.</p>
        <div className="ws2-actions"><button type="button" className="sales-v21-btn" onClick={onClose}>Annuler</button><button className="sales-v21-btn sales-v21-btn-primary" disabled={busy}>{busy ? "Enregistrement…" : "Valider la réception"}</button></div>
      </form>
    </Modal>
  );
}
