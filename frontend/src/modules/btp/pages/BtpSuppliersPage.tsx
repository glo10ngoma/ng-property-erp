import { useState } from "react";
import { BtpModulePage } from "../components/BtpUi";
import { Empty, FormDialog, Pill, Toolbar, btp, confirmAsk, errMsg, money, useLoad, type FieldSpec } from "../components/BtpWorkspaceKit";
import { PurchasesPanel } from "./BtpPurchasesPanel";

export function BtpSuppliersPage() {
  const [search, setSearch] = useState("");
  const { data, reload } = useLoad(() => btp.get("suppliers", search ? { search } : {}), [search]);
  const [edit, setEdit] = useState<any | null | false>(false);
  const rows: any[] = data?.items || [];
  const fields: FieldSpec[] = [
    { name: "name", label: "Raison sociale", required: true, span: 2 }, { name: "contact_name", label: "Contact" }, { name: "phone", label: "Téléphone" },
    { name: "email", label: "E-mail" }, { name: "status", label: "Statut", type: "select", required: true, options: [{ value: "ACTIVE", label: "Actif" }, { value: "INACTIVE", label: "Inactif" }] },
    { name: "address", label: "Adresse", type: "textarea" }, { name: "notes", label: "Notes", type: "textarea" },
  ];
  const clean = (v: Record<string, any>) => ({ name: v.name, contact_name: v.contact_name || undefined, phone: v.phone || undefined, email: v.email || undefined, address: v.address || undefined, notes: v.notes || undefined, status: v.status });
  const save = async (v: Record<string, any>) => { if (edit && edit.id) await btp.patch(`suppliers/${edit.id}`, clean(v)); else await btp.post("suppliers", clean(v)); reload(); };
  const remove = async (s: any) => { if (!confirmAsk(`Supprimer le fournisseur « ${s.name} » ?`)) return; try { await btp.del(`suppliers/${s.id}`); reload(); } catch (e) { window.alert(errMsg(e)); } };
  return (
    <BtpModulePage title="Fournisseurs" subtitle="Annuaire des fournisseurs et sous-traitants utilisés dans les achats de chantier." activeTab="suppliers">
      <section className="ws2-card">
        <Toolbar><input className="ws2-search" placeholder="Rechercher un fournisseur…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <button className="sales-v21-btn sales-v21-btn-primary" onClick={() => setEdit(null)}>+ Nouveau fournisseur</button></Toolbar>
        {rows.length ? <div className="ws2-table-wrap"><table className="ws2-table"><thead><tr><th>Fournisseur</th><th>Contact</th><th>Téléphone</th><th>E-mail</th><th className="r">Achats</th><th className="r">Total (USD)</th><th>Statut</th><th /></tr></thead><tbody>
          {rows.map((s) => <tr key={s.id}><td><strong>{s.name}</strong></td><td>{s.contact_name || "—"}</td><td>{s.phone || "—"}</td><td>{s.email || "—"}</td><td className="r">{s.purchase_count}</td><td className="r">{money(s.total_usd, "USD")}</td>
            <td><Pill tone={s.status === "ACTIVE" ? "green" : "grey"}>{s.status === "ACTIVE" ? "Actif" : "Inactif"}</Pill></td>
            <td className="r nowrap"><button className="ws2-link" onClick={() => setEdit(s)}>Modifier</button><button className="ws2-link danger" onClick={() => remove(s)}>Supprimer</button></td></tr>)}
        </tbody></table></div> : <Empty title="Aucun fournisseur" hint="Ajoutez vos fournisseurs pour les choisir dans les demandes d’achat." />}
        {edit !== false && <FormDialog title={edit ? "Modifier le fournisseur" : "Nouveau fournisseur"} fields={fields} onClose={() => setEdit(false)} onSubmit={save}
          initial={edit ? { ...edit, contact_name: edit.contact_name || "", phone: edit.phone || "", email: edit.email || "", address: edit.address || "", notes: edit.notes || "" } : { status: "ACTIVE" }} />}
      </section>
    </BtpModulePage>
  );
}

export function BtpPurchasesWorkspacePage() {
  return (
    <BtpModulePage title="Achats et fournisseurs" subtitle="Demandes, approbations, commandes et réceptions de tous les chantiers." activeTab="purchases">
      <PurchasesPanel phaseOptions={[]} />
    </BtpModulePage>
  );
}
