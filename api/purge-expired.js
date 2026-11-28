// MTE Registre — suppression des commerces dont l'abonnement est fini depuis plus de 30 jours
// (promesse faite dans la politique de confidentialité). Tâche planifiée Vercel, une fois par jour.
//
// SÉCURITÉ : par défaut le script ne SUPPRIME RIEN (mode « simulation ») : il envoie seulement sur Telegram
// la liste des commerces qui seraient supprimés. Pour activer la suppression réelle, définir dans Vercel
//   PURGE_ENABLED=1
// Autres réglages : PURGE_GRACE_DAYS (défaut 30), PURGE_KEEP (codes à ne jamais supprimer, séparés par des virgules),
// CRON_SECRET (si défini, Vercel l'envoie automatiquement et tout autre appel est refusé).
// Règles : seuls les commerces avec une date de fin d'abonnement dépassée de plus de 30 jours sont concernés ;
// au plus 5 par passage ; rien n'est supprimé si le registre est illisible ou vide.
import { cfg, db, validCode, REGISTRY_KEY, telegram } from "./_saspay.js";

const BUCKET = "product-photos";
const MAX_PER_RUN = 5;

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "Non autorisé" });
  const c = cfg();
  if (!(c.URL_ && c.KEY)) return res.status(500).json({ error: "Variables d'environnement manquantes" });
  const { rest, must } = db(c);
  const live = process.env.PURGE_ENABLED === "1";
  const graceDays = Math.max(7, parseInt(process.env.PURGE_GRACE_DAYS || "30", 10) || 30);
  const keep = new Set((process.env.PURGE_KEEP || "").split(",").map((x) => x.trim()).filter(Boolean));
  const H = { apikey: c.KEY, Authorization: `Bearer ${c.KEY}` };

  try {
    const r = await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`));
    const reg = (await r.json())[0]?.value;
    if (!Array.isArray(reg) || reg.length === 0) return res.status(200).json({ skipped: "registre illisible ou vide" });

    const limit = Date.now() - graceDays * 86400000;
    const due = reg.filter((s) => s && validCode(s.code) && !keep.has(s.code) && s.subscriptionUntil && new Date(s.subscriptionUntil).getTime() < limit);
    if (!due.length) return res.status(200).json({ live, due: 0 });
    const batch = due.slice(0, MAX_PER_RUN);

    if (!live) {
      await telegram(`🧹 MTE Registre — SIMULATION : ${due.length} commerce(s) seraient supprimés (abonnement fini depuis plus de ${graceDays} jours) :\n${batch.map((s) => `• ${s.name || s.code} (${s.code}) — fin ${String(s.subscriptionUntil).slice(0, 10)}`).join("\n")}\n\nPour activer la suppression : PURGE_ENABLED=1 dans Vercel. Pour en protéger un : PURGE_KEEP=CODE.`);
      return res.status(200).json({ live: false, due: due.length, codes: batch.map((s) => s.code) });
    }

    const done = [];
    for (const s of batch) {
      const code = s.code;
      await must(await rest(`kv_store?key=like.${encodeURIComponent("*:" + code)}`, { method: "DELETE" }));
      try {
        const l = await fetch(`${c.URL_}/storage/v1/object/list/${BUCKET}`, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ prefix: code, limit: 1000 }) });
        const files = l.ok ? await l.json() : [];
        if (files.length) await fetch(`${c.URL_}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: files.map((f) => `${code}/${f.name}`) }) });
      } catch (e) { /* le nettoyage des photos n'est pas bloquant */ }
      try { await rest(`user_profiles?shop_id=eq.${encodeURIComponent(code)}`, { method: "DELETE" }); } catch (e) {}
      done.push(s);
    }
    // Retire du registre uniquement ceux qui ont bien été supprimés (relecture juste avant l'écriture).
    const r2 = await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`));
    const cur = (await r2.json())[0]?.value;
    if (Array.isArray(cur)) {
      const gone = new Set(done.map((s) => s.code));
      await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: REGISTRY_KEY, value: cur.filter((s) => !gone.has(s.code)), updated_at: new Date().toISOString() }) }));
    }
    await telegram(`🧹 MTE Registre — ${done.length} commerce(s) supprimé(s) (abonnement fini depuis plus de ${graceDays} jours) :\n${done.map((s) => `• ${s.name || s.code} (${s.code})`).join("\n")}${due.length > done.length ? `\n(${due.length - done.length} autre(s) au prochain passage)` : ""}`);
    return res.status(200).json({ live: true, deleted: done.map((s) => s.code) });
  } catch (e) {
    console.error("purge-expired", e?.message);
    return res.status(500).json({ error: "Erreur du serveur." });
  }
}
