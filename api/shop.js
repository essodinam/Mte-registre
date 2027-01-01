// MTE Registre — serveur du commerce (sessions, données, connexions, parrainage).
// Actions (POST JSON) :
//   status / register / mine            : abonnement, enregistrement d'essai, code de parrainage (sans session)
//   session  { shopId }                 : ouvre une session (jeton signé) pour ce commerce
//   kv       { token, op, key, value }  : lecture / écriture / suppression des données du commerce (get | set | del | deleteAll)
//   login    { token, who, id, pin }    : vérifie le mot de passe gérant ou le code d'un vendeur / caissier (5 essais, puis blocage 15 min)
//   resume   { token }                  : échange un jeton « se souvenir » (empreinte) contre une session
//   setGerantPassword { token, current, next } : crée ou change le mot de passe du gérant
//   pushKey / pushSubscribe / pushUnsubscribe / pushTest { token, ... } : notifications sur le téléphone du gérant (stock bas, fin d'abonnement)
//   deleteShop { token, password, confirm } : le gérant supprime définitivement son commerce (mot de passe + SUPPRIMER)
//   addPerson { token, kind, name, commission, pin } : le gérant ajoute un vendeur ou un caissier
//   photoSign { token, kind, productId } : adresse d'envoi signée pour une photo (dossier du commerce uniquement)
//   photoDelete { token, url }           : supprime une photo du commerce
// Les empreintes de mots de passe et de codes ne quittent jamais le serveur.
// Le code de parrainage est distinct du code du commerce : le partager ne donne aucun accès.
// La récompense de parrainage est créditée côté serveur (voir activateSignup dans _saspay.js) seulement après un paiement confirmé.
import crypto from "node:crypto";
import { cfg, db, validCode, REGISTRY_KEY, telegram, premiumActive, PREMIUM_TRIAL_DAYS } from "./_saspay.js";
import { getVapid, sendPush, validSub } from "./_push.js";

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


// ---------- Sessions (jeton signé) ----------
const b64u = (b) => Buffer.from(b).toString("base64url");
const secretKey = (c) => crypto.createHash("sha256").update("mte-session:" + c.KEY).digest();
const TTL = { open: 12 * 3600e3, gerant: 12 * 3600e3, vendeur: 12 * 3600e3, caissier: 12 * 3600e3, remember: 30 * 86400e3 };
function sign(c, payload) {
  const body = b64u(JSON.stringify(payload));
  const mac = crypto.createHmac("sha256", secretKey(c)).update(body).digest("base64url");
  return `${body}.${mac}`;
}
function readToken(c, token) {
  try {
    const [body, mac] = String(token || "").split(".");
    const want = crypto.createHmac("sha256", secretKey(c)).update(body).digest("base64url");
    const a = Buffer.from(mac || ""), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    if (!p || !p.exp || p.exp < Date.now() || !validCode(p.sid)) return null;
    return p;
  } catch (e) { return null; }
}
const mint = (c, sid, role, extra = {}, ttl) => sign(c, { sid, role, ...extra, iat: Date.now(), exp: Date.now() + (ttl || TTL[role] || TTL.open) });
// Jeton renouvelé quand plus de la moitié de sa durée est écoulée.
const refreshed = (c, p) => (p.role !== "remember" && p.exp - Date.now() < (TTL[p.role] || TTL.open) / 2 ? mint(c, p.sid, p.role, { pid: p.pid, name: p.name, v: p.v }) : undefined);

// ---------- Empreintes (même format que l'application : "h1:" + SHA-256 salé) ----------
const hashPin = (pin, salt) => "h1:" + crypto.createHash("sha256").update(`wuri-pin:${salt}:${pin}`).digest("hex");
const timingSame = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const pinOk = (entered, stored, salt) => {
  if (stored == null || stored === "") return false;
  return String(stored).startsWith("h1:") ? timingSame(hashPin(entered, salt), stored) : timingSame(entered, stored); // ancien format en clair : migré après une connexion réussie
};
const tag = (stored) => crypto.createHash("sha256").update("v:" + String(stored)).digest("hex").slice(0, 12);

const BUCKET = "product-photos";
const isTestOrDemo = (sid) => sid === "TEST-MTE-DEV" || sid.startsWith("DEMO-");
const PEOPLE = { sellers: "vendeur", cashiers: "caissier" };
// Réglages que seul le gérant peut modifier (un vendeur ou un caissier connecté ne peut pas les écrire),
// et coordonnées du gérant qu'ils ne peuvent pas lire. Les données de travail (ventes, stock, clients…) restent ouvertes à tous les rôles.
const GERANT_WRITE_ONLY = new Set(["alertPhones", "gerantEmail", "momoRates", "salesGoal", "loyaltyRate", "shopLocation", "hours", "lockMinutes", "momoEnabled", "receiptFormat", "publicSlug", "publicPhone", "whatsappChannel", "shopLogo", "purchases", "closures", "expenses"]);
const GERANT_READ_ONLY = new Set(["gerantEmail", "alertPhones"]);
// Accès strict (déploiement progressif) : avec un commerce en mode strict, le code du commerce seul (session « open »)
// ne donne accès qu'à ce qu'il faut pour afficher l'écran de connexion. Le reste exige la connexion d'une personne.
//   - activé par commerce (registre : strict = true, bouton dans l'espace développeur) ou pour tous (variable STRICT_ACCESS_ALL=1)
const OPEN_READ = new Set(["shopName", "shopLogo", "businessType", "sellers", "cashiers", "adminPin"]);
const OPEN_SETUP_WRITE = new Set(["businessType", "shopName"]); // création d'un commerce : seulement tant qu'aucun gérant n'existe
const strictCache = new Map();
const BLOCKED_NAMES = new Set(["ai_usage", "pub", "pubslug", "authfail", "shops_registry"]);
const KEY_RE = /^([A-Za-z][A-Za-z0-9_-]{0,40}):([A-Za-z0-9-]{1,60})$/;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  const body = typeof req.body === "string" ? (() => { try { return JSON.parse(req.body); } catch (e) { return {}; } })() : req.body || {};
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
  const action = body.action;
  const heavy = action === "kv" || action === "resume";
  if (tooMany((heavy ? "k:" : "") + ip, heavy ? 3000 : 120)) return res.status(429).json({ error: "Trop d'essais. Réessaie dans quelques minutes." });
  const c = cfg();
  if (!(c.URL_ && c.KEY)) return res.status(503).json({ error: "Service indisponible." });
  const { rest, must } = db(c);
  const readKey = async (key) => { const rows = await (await must(await rest(`kv_store?key=eq.${encodeURIComponent(key)}&select=value`))).json(); return rows[0] ? rows[0].value : null; };
  const writeKey2 = async (key, value) => must(await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }) }));
  const SH = { apikey: c.KEY, Authorization: `Bearer ${c.KEY}` }; // accès au stockage des photos (clé serveur)
  const delKey = async (key) => must(await rest(`kv_store?key=eq.${encodeURIComponent(key)}`, { method: "DELETE" }));
  const out = (code, obj, p) => { const t = p ? refreshed(c, p) : undefined; return res.status(code).json(t ? { ...obj, token: t } : obj); };
  const strictOn = async (sid) => {
    if (isTestOrDemo(sid)) return false;
    if (process.env.STRICT_ACCESS_ALL === "1") return true;
    const hit = strictCache.get(sid);
    if (hit && Date.now() - hit.t < 30000) return hit.v;
    const reg = await readKey(REGISTRY_KEY);
    const v = !!(Array.isArray(reg) && reg.find((x) => x.code === sid)?.strict);
    strictCache.set(sid, { v, t: Date.now() });
    return v;
  };
  try {
    // ----- Sans session : abonnement, enregistrement d'essai, parrainage -----
    if (action === "status" || action === "register") {
      const shopId = String(body.shopId || "");
      if (!validCode(shopId)) return res.status(400).json({ error: "Commerce invalide." });
      const list = await readKey(REGISTRY_KEY); const L = Array.isArray(list) ? list : [];
      const i = L.findIndex((s) => s.code === shopId);
      if (action === "status") return res.status(200).json(i < 0 ? { found: false } : { found: true, subscriptionUntil: L[i].subscriptionUntil || null, businessType: L[i].businessType || null, lifetime: !!L[i].lifetime, premiumUntil: L[i].premiumUntil || null, premiumTrialUsed: !!L[i].premiumTrialUsed });
      const type = String(body.businessType || "").replace(/[^\w-]/g, "").slice(0, 30) || null;
      let next = null;
      if (i < 0) next = [...L, { code: shopId, businessType: type, createdAt: new Date().toISOString(), subscriptionUntil: new Date(Date.now() + 3 * 86400000).toISOString() }];
      else if (type && L[i].businessType !== type) next = L.map((s, k) => (k === i ? { ...s, businessType: type } : s));
      if (next) await writeKey2(REGISTRY_KEY, next);
      if (i < 0 && shopId !== "TEST-MTE-DEV" && !shopId.startsWith("DEMO-") && !tooMany("tg-register", 20)) { try { await telegram(`🆕 MTE Registre — nouveau commerce d'essai (3 jours) : ${shopId}${type ? ` · ${type}` : ""}`); } catch (e) { /* non bloquant */ } }
      return res.status(200).json({ ok: true });
    }
    if (action === "mine") {
      const shopId = String(body.shopId || "");
      if (!validCode(shopId)) return res.status(400).json({ error: "Commerce invalide." });
      const reg = await readKey(REGISTRY_KEY); const list = Array.isArray(reg) ? reg : [];
      const i = list.findIndex((s) => s.code === shopId);
      if (i < 0) return res.status(404).json({ error: "Commerce introuvable." });
      let entry = list[i];
      if (!validRefCode(entry.refCode)) {
        let code = "";
        for (let n = 0; n < 5 && !code; n++) { const cand = genRefCode(); if (!list.some((s) => s.refCode === cand)) code = cand; }
        if (!code) return res.status(500).json({ error: "Réessaie dans un instant." });
        entry = { ...entry, refCode: code };
        await writeKey2(REGISTRY_KEY, list.map((s, k) => (k === i ? entry : s)));
      }
      return res.status(200).json({ refCode: entry.refCode, count: entry.refCount || 0, months: entry.refMonths || 0, reward: REF_REWARD_MONTHS, cap: REF_CAP_MONTHS });
    }

    // ----- Ouverture de session -----
    if (action === "session") {
      const shopId = String(body.shopId || "");
      if (!validCode(shopId)) return res.status(400).json({ error: "Commerce invalide." });
      // Nouvelle version en ligne ? Le premier appel après un déploiement prévient le propriétaire sur Telegram (une seule fois par version).
      try {
        const sha = process.env.VERCEL_GIT_COMMIT_SHA;
        if (sha && process.env.VERCEL_ENV === "production") {
          const ins = await rest("kv_store", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify({ key: `deploy:${sha.slice(0, 12)}`, value: { at: new Date().toISOString() }, updated_at: new Date().toISOString() }) });
          const rows = ins.ok ? await ins.json() : [];
          if (rows.length) {
            const first = String(process.env.VERCEL_GIT_COMMIT_MESSAGE || "").split("\n")[0].slice(0, 200);
            await telegram(`🚀 MTE Registre — nouvelle version en ligne (${sha.slice(0, 7)}) :\n${first}`);
          }
        }
      } catch (e) { /* non bloquant */ }
      return res.status(200).json({ token: mint(c, shopId, "open") });
    }
    if (action === "resume") {
      const p = readToken(c, body.token);
      if (!p || p.role !== "remember") return res.status(401).json({ error: "Reconnecte-toi avec ton code." });
      const sid = p.sid;
      let stored = null, name = p.name;
      if (p.who === "gerant") stored = await readKey(`adminPin:${sid}`);
      else { const list = await readKey(`${p.who === "vendeur" ? "sellers" : "cashiers"}:${sid}`); const person = (Array.isArray(list) ? list : []).find((x) => x.id === p.pid); stored = person?.pin; name = person?.name || name; }
      if (!stored || tag(stored) !== p.v) return res.status(401).json({ error: "Code modifié : reconnecte-toi avec ton code." });
      const role = p.who;
      return res.status(200).json({ token: mint(c, sid, role, { pid: p.pid, name, v: p.v }), role, id: p.pid, name });
    }

    // ----- Toutes les autres actions exigent une session -----
    const p = readToken(c, body.token);
    if (!p || p.role === "remember") return res.status(401).json({ error: "Session expirée.", code: "session" });
    const sid = p.sid;

    if (action === "kv") {
      const m = KEY_RE.exec(String(body.key || ""));
      if (!m) return res.status(400).json({ error: "Clé invalide." });
      const [, name, suffix] = m;
      const op = body.op;
      // Clé globale de version de l'application : lisible et mise à jour par tout commerce connecté.
      if (name === "latestAppVersion" && suffix === "wuri") {
        if (op === "get") return out(200, { value: await readKey(body.key) }, p);
        if (op === "set" && (typeof body.value === "string" || typeof body.value === "number") && String(body.value).length <= 20) { await writeKey2(body.key, body.value); return out(200, { ok: true }, p); }
        return res.status(403).json({ error: "Interdit." });
      }
      if (suffix !== sid || BLOCKED_NAMES.has(name) || name.startsWith("authfail")) return res.status(403).json({ error: "Accès refusé." });
      if (p.role === "open" && (await strictOn(sid))) {
        const setupOk = op === "set" && OPEN_SETUP_WRITE.has(name) && !(await readKey(`adminPin:${sid}`));
        if (!(op === "get" ? OPEN_READ.has(name) : setupOk)) return res.status(403).json({ error: "Connecte-toi avec ton code.", code: "login" });
      }
      if ((p.role === "vendeur" || p.role === "caissier") && (op === "get" ? GERANT_READ_ONLY : GERANT_WRITE_ONLY).has(name)) return res.status(403).json({ error: "Réservé au gérant." });
      if (op === "deleteAll") {
        if (!isTestOrDemo(sid)) return res.status(403).json({ error: "Interdit." });
        await must(await rest(`kv_store?key=like.${encodeURIComponent("*:" + sid)}`, { method: "DELETE" }));
        try {
          const l = await fetch(`${c.URL_}/storage/v1/object/list/${BUCKET}`, { method: "POST", headers: { ...SH, "Content-Type": "application/json" }, body: JSON.stringify({ prefix: sid, limit: 1000 }) });
          const files = l.ok ? await l.json() : [];
          if (files.length) await fetch(`${c.URL_}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers: { ...SH, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: files.map((f) => `${sid}/${f.name}`) }) });
        } catch (e) { /* non bloquant */ }
        return out(200, { ok: true }, p);
      }
      if (name === "adminPin") {
        if (op === "get") return out(200, { value: (await readKey(body.key)) ? "set" : null }, p);
        return res.status(403).json({ error: "Utilise la page mot de passe." });
      }
      if (name in PEOPLE) {
        if (op === "get") { const v = await readKey(body.key); return out(200, { value: Array.isArray(v) ? v.map((x) => ({ ...x, pin: x.pin ? "set" : null })) : v }, p); }
        if (p.role !== "gerant") return res.status(403).json({ error: "Réservé au gérant." });
        if (op === "set") {
          const cur = await readKey(body.key); const curArr = Array.isArray(cur) ? cur : [];
          if (!Array.isArray(body.value)) return res.status(400).json({ error: "Valeur invalide." });
          const next = body.value.filter((x) => x && typeof x === "object" && x.id).map((x) => ({ ...x, pin: curArr.find((y) => y.id === x.id)?.pin ?? null }));
          await writeKey2(body.key, next);
          return out(200, { ok: true }, p);
        }
        if (op === "del") { await delKey(body.key); return out(200, { ok: true }, p); }
      }
      if (op === "get") return out(200, { value: await readKey(body.key) }, p);
      if (op === "set") {
        if (body.value === undefined || JSON.stringify(body.value).length > 5_000_000) return res.status(400).json({ error: "Valeur invalide." });
        await writeKey2(body.key, body.value);
        return out(200, { ok: true }, p);
      }
      if (op === "del") { await delKey(body.key); return out(200, { ok: true }, p); }
      return res.status(400).json({ error: "Opération inconnue." });
    }

    // ----- Connexion : verrouillage durable après 5 essais -----
    const lockKey = (who, id) => `authfail-${who}-${id || "x"}:${sid}`;
    const checkLock = async (who, id) => { const f = await readKey(lockKey(who, id)); return f && f.until && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0; };
    const addFail = async (who, id) => { const f = (await readKey(lockKey(who, id))) || {}; const fresh = !f.at || Date.now() - f.at > 15 * 60000; const n = (fresh ? 0 : f.n || 0) + 1; await writeKey2(lockKey(who, id), n >= 5 ? { n: 0, at: Date.now(), until: Date.now() + 15 * 60000 } : { n, at: Date.now() }); return n >= 5; };
    const clearFails = async (who, id) => { try { await delKey(lockKey(who, id)); } catch (e) {} };

    if (action === "login") {
      const who = body.who, id = who === "gerant" ? null : String(body.id || "");
      if (!["gerant", "vendeur", "caissier"].includes(who)) return res.status(400).json({ error: "Profil invalide." });
      const pin = String(body.pin ?? "");
      if (!pin || pin.length > 100) return res.status(400).json({ error: "Code manquant." });
      const wait = await checkLock(who, id);
      if (wait) return res.status(429).json({ error: `Trop d'essais. Réessaie dans ${wait} minute${wait > 1 ? "s" : ""}.` });
      let stored, salt, name = "Gérant", person = null, listKey = null, list = null;
      if (who === "gerant") { stored = await readKey(`adminPin:${sid}`); salt = `${sid}:gerant`; }
      else {
        listKey = `${who === "vendeur" ? "sellers" : "cashiers"}:${sid}`;
        list = await readKey(listKey); person = (Array.isArray(list) ? list : []).find((x) => x.id === id);
        stored = person?.pin; salt = `${sid}:${id}`; name = person?.name;
      }
      if (!pinOk(pin, stored, salt)) {
        const locked = await addFail(who, id);
        await new Promise((r) => setTimeout(r, 400));
        return res.status(401).json({ error: locked ? "Trop d'essais. Réessaie dans 15 minutes." : who === "gerant" ? "Mot de passe incorrect" : "Code incorrect" });
      }
      await clearFails(who, id);
      let cur = stored;
      if (!String(stored).startsWith("h1:")) { // migration de l'ancien format en clair
        cur = hashPin(pin, salt);
        if (who === "gerant") await writeKey2(`adminPin:${sid}`, cur);
        else await writeKey2(listKey, list.map((x) => (x.id === id ? { ...x, pin: cur } : x)));
      }
      const extra = { pid: id, name, v: tag(cur) };
      const resp = { token: mint(c, sid, who, extra), role: who, id, name };
      if (body.remember) resp.remember = mint(c, sid, "remember", { ...extra, who }, TTL.remember);
      return res.status(200).json(resp);
    }

    if (action === "setGerantPassword") {
      const next = String(body.next ?? "");
      if (!isTestOrDemo(sid) && !(next.length >= 6 && next.length <= 100 && /[A-Za-z]/.test(next) && /\d/.test(next))) return res.status(400).json({ error: "6 caractères minimum, avec au moins une lettre et un chiffre." });
      const stored = await readKey(`adminPin:${sid}`);
      if (stored) {
        if (p.role !== "gerant") return res.status(403).json({ error: "Réservé au gérant." });
        const wait = await checkLock("gerant", null);
        if (wait) return res.status(429).json({ error: `Trop d'essais. Réessaie dans ${wait} minute${wait > 1 ? "s" : ""}.` });
        if (!pinOk(String(body.current ?? ""), stored, `${sid}:gerant`)) { const locked = await addFail("gerant", null); return res.status(401).json({ error: locked ? "Trop d'essais. Réessaie dans 15 minutes." : "Mot de passe actuel incorrect." }); }
        await clearFails("gerant", null);
      } else if (p.role !== "open" && p.role !== "gerant") return res.status(403).json({ error: "Réservé au gérant." });
      const h = hashPin(next, `${sid}:gerant`);
      await writeKey2(`adminPin:${sid}`, h);
      return res.status(200).json({ ok: true, token: mint(c, sid, "gerant", { name: "Gérant", v: tag(h) }) });
    }

    if (action === "premiumTrial") {
      // Essai Premium gratuit : une seule fois par commerce, réservé au gérant.
      if (p.role !== "gerant") return res.status(403).json({ error: "Réservé au gérant." });
      if (sid === "TEST-MTE-DEV" || sid.startsWith("DEMO-") || !validCode(sid)) return res.status(403).json({ error: "Indisponible pour ce commerce." });
      const reg = await readKey(REGISTRY_KEY); const list = Array.isArray(reg) ? reg : [];
      const entry = list.find((x) => x.code === sid);
      if (!entry) return res.status(404).json({ error: "Commerce introuvable." });
      if (entry.premiumTrialUsed) return res.status(409).json({ error: "L'essai gratuit a déjà été utilisé pour ce commerce." });
      if (premiumActive(entry)) return res.status(409).json({ error: "Le Premium est déjà actif." });
      const until = new Date(Date.now() + PREMIUM_TRIAL_DAYS * 86400000).toISOString();
      await writeKey2(REGISTRY_KEY, list.map((x) => (x.code === sid ? { ...x, premiumUntil: until, premiumTrialUsed: true } : x)));
      try { await telegram(`💎 MTE Registre — essai Premium démarré : ${sid} (${PREMIUM_TRIAL_DAYS} jours)`); } catch (e) { /* non bloquant */ }
      return out(200, { ok: true, premiumUntil: until }, p);
    }

    if (action === "pushKey" || action === "pushSubscribe" || action === "pushUnsubscribe" || action === "pushTest") {
      if (p.role !== "gerant") return res.status(403).json({ error: "Réservé au gérant." });
      if (!validCode(sid)) return res.status(403).json({ error: "Commerce invalide." });
      const vapid = await getVapid({ get: readKey, set: async (k, v, ign) => must(await rest("kv_store", { method: "POST", headers: { Prefer: ign ? "resolution=ignore-duplicates" : "resolution=merge-duplicates" }, body: JSON.stringify({ key: k, value: v, updated_at: new Date().toISOString() }) })) });
      if (action === "pushKey") return out(200, { publicKey: vapid.publicKey }, p);
      const cur = await readKey(`push:${sid}`);
      const rec = cur && Array.isArray(cur.subs) ? cur : { subs: [] };
      if (action === "pushSubscribe") {
        if (!validSub(body.subscription)) return res.status(400).json({ error: "Abonnement invalide." });
        const sub = { endpoint: body.subscription.endpoint, keys: { p256dh: body.subscription.keys.p256dh, auth: body.subscription.keys.auth }, at: Date.now() };
        rec.subs = [...rec.subs.filter((x) => x.endpoint !== sub.endpoint), sub].slice(-5);
        await writeKey2(`push:${sid}`, rec);
        return out(200, { ok: true }, p);
      }
      if (action === "pushUnsubscribe") {
        rec.subs = rec.subs.filter((x) => x.endpoint !== String(body.endpoint || ""));
        await writeKey2(`push:${sid}`, rec);
        return out(200, { ok: true }, p);
      }
      let ok = 0;
      for (const sub of rec.subs) if ((await sendPush(vapid, sub, { title: "🔔 MTE Registre", body: "Les notifications fonctionnent sur ce téléphone.", url: "/" })) === "ok") ok += 1;
      return out(200, { sent: ok, devices: rec.subs.length }, p);
    }

    if (action === "deleteShop") {
      // Suppression définitive du commerce par son gérant : mot de passe + mot de confirmation exigés.
      if (p.role !== "gerant") return res.status(403).json({ error: "Réservé au gérant." });
      if (sid === "TEST-MTE-DEV" || !validCode(sid)) return res.status(403).json({ error: "Ce commerce ne peut pas être supprimé ici." });
      if (String(body.confirm ?? "").trim().toUpperCase() !== "SUPPRIMER") return res.status(400).json({ error: "Écris SUPPRIMER pour confirmer." });
      const stored = await readKey(`adminPin:${sid}`);
      if (stored) {
        const wait = await checkLock("gerant", null);
        if (wait) return res.status(429).json({ error: `Trop d'essais. Réessaie dans ${wait} minute${wait > 1 ? "s" : ""}.` });
        if (!pinOk(String(body.password ?? ""), stored, `${sid}:gerant`)) { const locked = await addFail("gerant", null); return res.status(401).json({ error: locked ? "Trop d'essais. Réessaie dans 15 minutes." : "Mot de passe incorrect." }); }
        await clearFails("gerant", null);
      }
      const reg = await readKey(REGISTRY_KEY);
      const entry = Array.isArray(reg) ? reg.find((x) => x && x.code === sid) : null;
      await must(await rest(`kv_store?key=like.${encodeURIComponent("*:" + sid)}`, { method: "DELETE" }));
      try {
        const l = await fetch(`${c.URL_}/storage/v1/object/list/${BUCKET}`, { method: "POST", headers: { ...SH, "Content-Type": "application/json" }, body: JSON.stringify({ prefix: sid, limit: 1000 }) });
        const files = l.ok ? await l.json() : [];
        if (files.length) await fetch(`${c.URL_}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers: { ...SH, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: files.map((f) => `${sid}/${f.name}`) }) });
      } catch (e) { /* le nettoyage des photos n'est pas bloquant */ }
      try { await rest(`user_profiles?shop_id=eq.${encodeURIComponent(sid)}`, { method: "DELETE" }); } catch (e) { /* non bloquant */ }
      const reg2 = await readKey(REGISTRY_KEY);
      if (Array.isArray(reg2)) await writeKey2(REGISTRY_KEY, reg2.filter((x) => !(x && x.code === sid)));
      try { await telegram(`🗑️ MTE Registre — commerce supprimé par son gérant : ${sid}${entry?.lifetime ? " (licence à vie)" : ""}`); } catch (e) { /* non bloquant */ }
      return res.status(200).json({ ok: true });
    }

    if (action === "addPerson") {
      if (p.role !== "gerant") return res.status(403).json({ error: "Réservé au gérant." });
      const kind = body.kind === "caissier" ? "caissier" : body.kind === "vendeur" ? "vendeur" : null;
      const pin = String(body.pin ?? ""), nm = String(body.name ?? "").trim().slice(0, 60);
      if (!kind || !nm || !/^\d{4}$/.test(pin)) return res.status(400).json({ error: "Nom et code à 4 chiffres requis." });
      const key = `${kind === "vendeur" ? "sellers" : "cashiers"}:${sid}`;
      const cur = await readKey(key); const arr = Array.isArray(cur) ? cur : [];
      const id = crypto.randomBytes(6).toString("hex");
      const person = kind === "vendeur" ? { id, name: nm, pin: hashPin(pin, `${sid}:${id}`), commission: Number(body.commission) || 0 } : { id, name: nm, pin: hashPin(pin, `${sid}:${id}`) };
      await writeKey2(key, [...arr, person]);
      return out(200, { ok: true, list: [...arr, person].map((x) => ({ ...x, pin: x.pin ? "set" : null })) }, p);
    }

    if ((action === "photoSign" || action === "photoDelete") && p.role === "open" && (await strictOn(sid))) return res.status(403).json({ error: "Connecte-toi avec ton code.", code: "login" });
    if (action === "photoSign") {
      const kind = body.kind === "logo" ? "logo" : "product";
      const pid = String(body.productId || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
      if (kind === "product" && !pid) return res.status(400).json({ error: "Article invalide." });
      const path = `${sid}/${kind === "logo" ? "_logo" : pid}-${Date.now()}.jpg`;
      const r = await fetch(`${c.URL_}/storage/v1/object/upload/sign/${BUCKET}/${path}`, { method: "POST", headers: { ...SH, "Content-Type": "application/json" }, body: "{}" });
      if (!r.ok) return res.status(502).json({ error: "Envoi de la photo indisponible." });
      const d = await r.json();
      const token = d.token || (d.url ? new URL(d.url, c.URL_).searchParams.get("token") : "");
      if (!token) return res.status(502).json({ error: "Envoi de la photo indisponible." });
      return out(200, { path, token, publicUrl: `${c.URL_}/storage/v1/object/public/${BUCKET}/${path}` }, p);
    }
    if (action === "photoDelete") {
      const marker = `/${BUCKET}/`;
      const url = String(body.url || ""); const idx = url.indexOf(marker);
      const path = idx < 0 ? "" : decodeURIComponent(url.slice(idx + marker.length).split("?")[0]);
      if (!path.startsWith(sid + "/") || path.includes("..")) return res.status(403).json({ error: "Accès refusé." });
      await fetch(`${c.URL_}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers: { ...SH, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: [path] }) });
      return out(200, { ok: true }, p);
    }
    return res.status(400).json({ error: "Action inconnue." });
  } catch (e) {
    return res.status(500).json({ error: "Erreur serveur." });
  }
}
