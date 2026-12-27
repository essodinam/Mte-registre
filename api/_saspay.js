// MTE Registre — outils communs pour les paiements SasPay (abonnement).
// Ce fichier (préfixe « _ ») n'est PAS une adresse publique : il est seulement importé.
//
// Variables d'environnement (Vercel → Settings → Environment Variables) :
//   SASPAY_SECRET_KEY        clé secrète SasPay (sk_test_… pour les essais, sk_live_… en vrai)
//   SASPAY_WEBHOOK_SECRET    secret de signature du webhook (celui saisi dans SasPay)
//   SASPAY_CONTACT_EMAIL     e-mail exigé par SasPay pour chaque paiement (le tien)
//   SUBSCRIPTION_PRICE_XOF   prix d'un mois d'abonnement, ex. 5000
//   SASPAY_SALE_SHOPS        codes des commerces autorisés à encaisser les ventes en ligne sur TON compte SasPay,
//                            séparés par des virgules (ex. BARAKAT-1,KABATEC-2). Vide = désactivé.
//   APP_URL                  (facultatif) https://mte-registre.vercel.app
//   SUPABASE_SERVICE_KEY, VITE_SUPABASE_URL ou SUPABASE_URL (déjà en place)


export const REGISTRY_KEY = "shops_registry";
// Licence à vie (Standard) : paiement unique, nombre de licences limité. Réglable dans Vercel :
//   LIFETIME_PRICE_XOF (défaut 70000), LIFETIME_MAX (défaut 30)
export const LIFETIME_PRICE = (() => { const n = Number(process.env.LIFETIME_PRICE_XOF); return Number.isFinite(n) && n > 0 ? Math.round(n) : 70000; })();
export const LIFETIME_MAX = (() => { const n = Number(process.env.LIFETIME_MAX); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30; })();
// Premium : options en plus du Standard (assistant IA, plus de personnel et de dépôts, rapport détaillé).
//   PREMIUM_PRICE_XOF (défaut 5000 / mois), PREMIUM_PRICE_YEAR_XOF (défaut 50000 / an)
const envPrice = (n, d) => { const v = Number(process.env[n]); return Number.isFinite(v) && v > 0 ? Math.round(v) : d; };
export const PREMIUM_PLANS = { 1: envPrice("PREMIUM_PRICE_XOF", 5000), 12: envPrice("PREMIUM_PRICE_YEAR_XOF", 50000) };
export const PREMIUM_TRIAL_DAYS = 7;
export const premiumActive = (s) => !!(s && s.premiumUntil && new Date(s.premiumUntil) > new Date());
export const LIFETIME_UNTIL = "2999-12-31T00:00:00.000Z";
export const lifetimeLeft = (list) => Math.max(0, LIFETIME_MAX - (Array.isArray(list) ? list.filter((s) => s.lifetime).length : 0));
export const validCode = (c) => /^[A-Za-z0-9-]{1,64}$/.test(c || "");
const SASPAY_BASE = "https://api.saspay.me/api/v1";

export function cfg() {
  const URL_ = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").replace(/\/$/, "");
  const KEY = process.env.SUPABASE_SERVICE_KEY;
  const price = Number(process.env.SUBSCRIPTION_PRICE_XOF);
  return {
    URL_, KEY,
    sk: process.env.SASPAY_SECRET_KEY || "",
    whSecret: process.env.SASPAY_WEBHOOK_SECRET || "",
    email: process.env.SASPAY_CONTACT_EMAIL || "",
    price: Number.isFinite(price) && price > 0 ? Math.round(price) : 0,
    appUrl: (process.env.APP_URL || "https://mte-registre.vercel.app").replace(/\/$/, ""),
    months: 1,
  };
}

export function db(c) {
  const H = { apikey: c.KEY, Authorization: `Bearer ${c.KEY}` };
  const rest = (path, opts = {}) => fetch(`${c.URL_}/rest/v1/${path}`, { ...opts, headers: { ...H, "Content-Type": "application/json", ...(opts.headers || {}) } });
  const must = async (r) => { if (!r.ok) throw new Error(`Base de données : ${r.status}`); return r; };
  return { rest, must };
}

export async function saspay(c, path, opts = {}) {
  const r = await fetch(`${SASPAY_BASE}${path}`, { ...opts, headers: { Authorization: `Bearer ${c.sk}`, "Content-Type": "application/json", ...(opts.headers || {}) } });
  let j = null;
  try { j = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, body: j, data: j && j.data !== undefined ? j.data : j };
}

// Prolonge l'abonnement du commerce de `months` mois (à partir d'aujourd'hui, ou de la fin actuelle si elle est future).
export async function extendSubscription(c, shopId, months) {
  const { rest, must } = db(c);
  const r = await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`));
  const rows = await r.json();
  const reg = rows[0] ? rows[0].value : null;
  const list = Array.isArray(reg) ? reg : [];
  let until = null;
  const next = list.map((s) => {
    if (s.code !== shopId) return s;
    const base = s.subscriptionUntil && new Date(s.subscriptionUntil) > new Date() ? new Date(s.subscriptionUntil) : new Date();
    base.setMonth(base.getMonth() + months);
    until = base.toISOString();
    return { ...s, subscriptionUntil: until };
  });
  if (!until) throw new Error("Commerce introuvable dans le registre.");
  await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: REGISTRY_KEY, value: next, updated_at: new Date().toISOString() }) }));
  try { await telegram(`💳 MTE Registre — renouvellement : ${shopId} +${months} mois, jusqu'au ${until.slice(0, 10)}`); } catch (e) { /* non bloquant */ }
  return until;
}

// Prolonge le Premium du commerce de `months` mois (à partir d'aujourd'hui, ou de la fin actuelle si elle est future).
export async function extendPremium(c, shopId, months) {
  const { rest, must } = db(c);
  const r = await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`));
  const rows = await r.json();
  const list = Array.isArray(rows[0]?.value) ? rows[0].value : [];
  let until = null;
  const next = list.map((s) => {
    if (s.code !== shopId) return s;
    const base = s.premiumUntil && new Date(s.premiumUntil) > new Date() ? new Date(s.premiumUntil) : new Date();
    base.setMonth(base.getMonth() + months);
    until = base.toISOString();
    return { ...s, premiumUntil: until };
  });
  if (!until) throw new Error("Commerce introuvable dans le registre.");
  await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: REGISTRY_KEY, value: next, updated_at: new Date().toISOString() }) }));
  try { await telegram(`💎 MTE Registre — Premium payé : ${shopId} +${months} mois, jusqu'au ${until.slice(0, 10)}`); } catch (e) { /* non bloquant */ }
  return until;
}

// Passe un commerce existant en licence à vie (une seule fois : sans effet s'il l'est déjà).
export async function grantLifetime(c, shopId) {
  const { rest, must } = db(c);
  const r = await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`));
  const rows = await r.json();
  const list = Array.isArray(rows[0]?.value) ? rows[0].value : [];
  if (!list.some((s) => s.code === shopId)) throw new Error("Commerce introuvable dans le registre.");
  const next = list.map((s) => (s.code === shopId ? { ...s, lifetime: true, subscriptionUntil: LIFETIME_UNTIL } : s));
  await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: REGISTRY_KEY, value: next, updated_at: new Date().toISOString() }) }));
  await telegram(`⭐ Licence à vie vendue : ${shopId} (${next.filter((s) => s.lifetime).length}/${LIFETIME_MAX})`);
  return LIFETIME_UNTIL;
}

// Vérifie auprès de SasPay qu'une session est vraiment payée, puis prolonge l'abonnement UNE seule fois.
// Retourne { paid, until? }.
export async function settle(c, pending) {
  if (pending.applied_at) return { paid: true };
  const st = await saspay(c, `/checkout-sessions/${encodeURIComponent(pending.session_id)}/status/`);
  if (!st.ok || !st.data) return { paid: false };
  const ok = String(st.data.transaction_status || "").toUpperCase() === "SUCCESS" && String(st.data.status || "").toUpperCase() === "PAID";
  if (!ok) return { paid: false, status: st.data.status || null };
  // Contrôle du montant et de la devise réellement payés.
  const det = await saspay(c, `/checkout-sessions/${encodeURIComponent(pending.session_id)}/`);
  if (!det.ok || !det.data) return { paid: false };
  if (Number(det.data.amount) !== Number(pending.amount) || String(det.data.currency || "").toUpperCase() !== String(pending.currency).toUpperCase()) {
    return { paid: false, status: "montant_different" };
  }
  // « Réservation » atomique : un seul appel peut marquer la ligne, donc un seul peut prolonger.
  const { rest, must } = db(c);
  const claim = await must(await rest(`saspay_pending?ref=eq.${encodeURIComponent(pending.ref)}&applied_at=is.null`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ applied_at: new Date().toISOString() }) }));
  const claimed = await claim.json();
  if (!claimed.length) return { paid: true };
  if (pending.kind === "sale") return { paid: true }; // vente en boutique : pas d'abonnement à prolonger
  try {
    const isLifetime = String(pending.label || "").includes("lf|");
    const isPremium = String(pending.label || "").startsWith("pm|");
    const until = pending.kind === "signup" ? await activateSignup(c, pending) : isPremium ? await extendPremium(c, pending.shop_id, Number(pending.months) || 1) : isLifetime ? await grantLifetime(c, pending.shop_id) : await extendSubscription(c, pending.shop_id, pending.months);
    return { paid: true, until };
  } catch (e) {
    // Échec : on libère la ligne pour pouvoir réessayer.
    await rest(`saspay_pending?ref=eq.${encodeURIComponent(pending.ref)}`, { method: "PATCH", body: JSON.stringify({ applied_at: null }) });
    throw e;
  }
}

// Message Telegram au propriétaire (facultatif : sans TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID, ne fait rien).
export async function telegram(text) {
  const TOKEN = process.env.TELEGRAM_BOT_TOKEN, CHAT = process.env.TELEGRAM_CHAT_ID;
  if (!TOKEN || !CHAT) return;
  try { await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text }) }); } catch (e) { /* une alerte ratée ne doit rien bloquer */ }
}

// Envoie le code du commerce par e-mail au commerçant (service Resend). Sans RESEND_API_KEY, ne fait rien.
//   RESEND_API_KEY  clé Resend ; RESEND_FROM  expéditeur, ex. « MTE Registre <contact@ton-domaine.com> » (domaine vérifié chez Resend)
async function emailCode(to, first, code, months) {
  const KEY = process.env.RESEND_API_KEY;
  if (!KEY || !to) return;
  const from = process.env.RESEND_FROM || "MTE Registre <onboarding@resend.dev>";
  const app = (process.env.APP_URL || "https://mte-registre.vercel.app").replace(/\/$/, "");
  const esc = (x) => String(x).replace(/[<>&"]/g, "");
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from, to: [to], subject: "Ton commerce MTE Registre est créé — voici ton code",
        html: `<div style="font-family:Arial,sans-serif;max-width:480px"><h2>Bienvenue ${esc(first)} !</h2><p>${months ? `Ton paiement est confirmé : ton abonnement de ${months} mois est actif.` : "Ton paiement est confirmé : ta licence à vie est active."}</p><p>Ton code de commerce :</p><p style="font-size:26px;letter-spacing:4px;font-weight:bold;background:#F0ECE3;padding:12px;text-align:center">${esc(code)}</p><p>Garde-le précieusement : il sert à connecter tes autres appareils et tes employés.</p><p><a href="${app}">Ouvrir l'application</a></p><p style="color:#777;font-size:12px">MTE Registre</p></div>`,
      }),
    });
  } catch (e) { /* un e-mail raté ne doit rien bloquer */ }
}

// Inscription payée : crée le commerce dans le registre (une seule fois grâce à la « réservation » de settle)
// avec l'abonnement acheté, puis marque le profil comme payé.
export async function activateSignup(c, pending) {
  const { rest, must } = db(c);
  const r = await must(await rest(`kv_store?key=eq.${encodeURIComponent(REGISTRY_KEY)}&select=value`));
  const rows = await r.json();
  const list = Array.isArray(rows[0]?.value) ? rows[0].value : [];
  const lifetime = String(pending.label || "").includes("lf|");
  const until = lifetime ? new Date(LIFETIME_UNTIL) : new Date();
  if (!lifetime) until.setMonth(until.getMonth() + (pending.months || 1));
  if (!list.some((s) => s.code === pending.shop_id)) {
    const bt = /(?:^|\|)bt:(\w+)\|/.exec(pending.label || "")?.[1] || null;
    if (bt) await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: `businessType:${pending.shop_id}`, value: bt, updated_at: new Date().toISOString() }) }));
    const rf = /rf:(MTE-[A-HJ-NP-Z2-9]{6})\|/.exec(pending.label || "")?.[1] || null;
    const entry = { code: pending.shop_id, businessType: bt, createdAt: new Date().toISOString(), subscriptionUntil: until.toISOString(), source: "inscription", ...(lifetime ? { lifetime: true } : {}) };
    // Parrainage : le parrain gagne des mois offerts (plafonnés), seulement parce que ce paiement est confirmé.
    const pi = rf ? list.findIndex((s) => s.refCode === rf) : -1;
    if (pi >= 0 && (list[pi].refMonths || 0) < 12) {
      const base = list[pi].subscriptionUntil && new Date(list[pi].subscriptionUntil) > new Date() ? new Date(list[pi].subscriptionUntil) : new Date();
      base.setMonth(base.getMonth() + 1);
      list[pi] = { ...list[pi], subscriptionUntil: base.toISOString(), refCount: (list[pi].refCount || 0) + 1, refMonths: (list[pi].refMonths || 0) + 1 };
      entry.referredBy = rf;
      await telegram(`🎁 Parrainage : ${rf} gagne 1 mois offert (nouveau commerce ${pending.shop_id}).`);
    }
    list.push(entry);
    await must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: REGISTRY_KEY, value: list, updated_at: new Date().toISOString() }) }));
  }
  const pr = await must(await rest(`user_profiles?shop_id=eq.${encodeURIComponent(pending.shop_id)}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "paye", paid_at: new Date().toISOString() }) }));
  const prof = (await pr.json())[0];
  if (prof) await emailCode(prof.email, prof.first_name, pending.shop_id, lifetime ? 0 : pending.months);
  await telegram(`🆕 Nouveau commerce payé : ${prof ? `${prof.business_name} — ${prof.first_name} ${prof.last_name}, ${prof.phone}${prof.city ? `, ${prof.city}` : ""}` : pending.shop_id}\nCode : ${pending.shop_id} · ${lifetime ? "LICENCE À VIE" : pending.months + " mois"} · ${Number(pending.amount).toLocaleString("fr-FR")} FCFA`);
  return until.toISOString();
}

export const saleShops = () => (process.env.SASPAY_SALE_SHOPS || "").split(",").map((x) => x.trim()).filter(Boolean);
