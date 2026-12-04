// MTE Registre — parrainage.
// Actions (POST JSON) :
//   mine  { shopId } → { refCode, count, months, reward, cap }   (crée le code de parrainage du commerce s'il n'existe pas)
// Le code de parrainage est distinct du code du commerce : le partager ne donne aucun accès.
// La récompense est créditée côté serveur (voir activateSignup dans _saspay.js) seulement après un paiement confirmé.
import crypto from "node:crypto";
import { cfg, db, validCode, REGISTRY_KEY } from "./_saspay.js";

export const REF_REWARD_MONTHS = 1; // mois offerts au parrain pour chaque filleul qui paie
export const REF_CAP_MONTHS = 12; // plafond de mois offerts par commerce
const hits = new Map();
function tooMany(key, max) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 10 * 60 * 1000);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > max;
}
export const genRefCode = () => {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "MTE-" + Array.from(crypto.randomBytes(6), (b) => A[b % A.length]).join("");
};
export const validRefCode = (c) => /^MTE-[A-HJ-NP-Z2-9]{6}$/.test(c || "");

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  const body = typeof req.body === "string" ? (() => { try { return JSON.parse(req.body); } catch (e) { return {}; } })() : req.body || {};
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
  if (tooMany(ip, 60)) return res.status(429).json({ error: "Trop d'essais. Réessaie dans quelques minutes." });
  const c = cfg();
  if (!(c.URL_ && c.KEY)) return res.status(503).json({ error: "Service indisponible." });
  const { rest, must } = db(c);
  try {
    // Statut d'un commerce (abonnement) : remplace la lecture directe de la liste des commerces par l'application.
    if (body.action === "status" || body.action === "register") {
      if (tooMany("s:" + ip, 400)) return res.status(429).json({ error: "Trop d'essais. Réessaie dans quelques minutes." });
      const shopId = String(body.shopId || "");
      if (!validCode(shopId)) return res.status(400).json({ error: "Commerce invalide." });
      const rows = await (await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`))).json();
      const list = Array.isArray(rows[0]?.value) ? rows[0].value : [];
      const i = list.findIndex((s) => s.code === shopId);
      if (body.action === "status") {
        return res.status(200).json(i < 0 ? { found: false } : { found: true, subscriptionUntil: list[i].subscriptionUntil || null, businessType: list[i].businessType || null });
      }
      // register : crée l'entrée d'essai (3 jours) si elle n'existe pas ; sinon complète seulement le type d'activité.
      const type = String(body.businessType || "").replace(/[^\w-]/g, "").slice(0, 30) || null;
      let next = null;
      if (i < 0) next = [...list, { code: shopId, businessType: type, createdAt: new Date().toISOString(), subscriptionUntil: new Date(Date.now() + 3 * 86400000).toISOString() }];
      else if (type && list[i].businessType !== type) next = list.map((s, k) => (k === i ? { ...s, businessType: type } : s));
      if (next) await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: REGISTRY_KEY, value: next, updated_at: new Date().toISOString() }) }));
      return res.status(200).json({ ok: true });
    }
    if (body.action === "mine") {
      const shopId = String(body.shopId || "");
      if (!validCode(shopId)) return res.status(400).json({ error: "Commerce invalide." });
      const rows = await (await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`))).json();
      const list = Array.isArray(rows[0]?.value) ? rows[0].value : [];
      const i = list.findIndex((s) => s.code === shopId);
      if (i < 0) return res.status(404).json({ error: "Commerce introuvable." });
      let entry = list[i];
      if (!validRefCode(entry.refCode)) {
        let code = "";
        for (let n = 0; n < 5 && !code; n++) { const cand = genRefCode(); if (!list.some((s) => s.refCode === cand)) code = cand; }
        if (!code) return res.status(500).json({ error: "Réessaie dans un instant." });
        entry = { ...entry, refCode: code };
        const next = list.map((s, k) => (k === i ? entry : s));
        await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: REGISTRY_KEY, value: next, updated_at: new Date().toISOString() }) }));
      }
      return res.status(200).json({ refCode: entry.refCode, count: entry.refCount || 0, months: entry.refMonths || 0, reward: REF_REWARD_MONTHS, cap: REF_CAP_MONTHS });
    }
    return res.status(400).json({ error: "Action inconnue." });
  } catch (e) {
    return res.status(500).json({ error: "Erreur serveur." });
  }
}
