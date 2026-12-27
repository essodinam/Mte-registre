// MTE Registre — notifications Web Push, sans bibliothèque externe (chiffrement RFC 8291, signature VAPID RFC 8292).
// Les clés VAPID sont créées au premier usage et gardées côté serveur dans kv_store (clé "vapid_keys").
import crypto from "node:crypto";

const VAPID_SUBJECT = "https://mte-registre.vercel.app";
const b64u = (b) => Buffer.from(b).toString("base64url");

function sb() {
  const URL_ = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").replace(/\/$/, "");
  const KEY = process.env.SUPABASE_SERVICE_KEY;
  const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
  const get = async (key) => {
    const r = await fetch(`${URL_}/rest/v1/kv_store?key=eq.${encodeURIComponent(key)}&select=value`, { headers: H });
    if (!r.ok) throw new Error("Base de données : " + r.status);
    const rows = await r.json();
    return rows[0] ? rows[0].value : null;
  };
  const set = async (key, value, ignoreDup = false) => {
    const r = await fetch(`${URL_}/rest/v1/kv_store`, { method: "POST", headers: { ...H, Prefer: ignoreDup ? "resolution=ignore-duplicates" : "resolution=merge-duplicates" }, body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }) });
    if (!r.ok) throw new Error("Base de données : " + r.status);
  };
  return { get, set, URL_, H };
}

export async function getVapid(db = sb()) {
  let v = await db.get("vapid_keys");
  if (!v || !v.d) {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const j = privateKey.export({ format: "jwk" });
    await db.set("vapid_keys", { d: j.d, x: j.x, y: j.y }, true); // ignore si une autre requête l'a déjà créée
    v = await db.get("vapid_keys");
  }
  const publicKey = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(v.x, "base64url"), Buffer.from(v.y, "base64url")]));
  const priv = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-256", d: v.d, x: v.x, y: v.y }, format: "jwk" });
  return { publicKey, priv };
}

export function encryptPayload(sub, text) {
  const ua = Buffer.from(sub.keys.p256dh, "base64url");
  const auth = Buffer.from(sub.keys.auth, "base64url");
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(ua);
  const hk = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));
  const ikm = hk(secret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua, asPub]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hk(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hk(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const enc = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, enc]);
}

// Envoie une notification. Renvoie "ok", "gone" (abonnement expiré : à supprimer) ou "error".
export async function sendPush(vapid, sub, payload) {
  try {
    const u = new URL(sub.endpoint);
    const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
    const claims = b64u(JSON.stringify({ aud: u.origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT }));
    const sig = crypto.sign("sha256", Buffer.from(`${head}.${claims}`), { key: vapid.priv, dsaEncoding: "ieee-p1363" });
    const r = await fetch(sub.endpoint, {
      method: "POST",
      headers: { Authorization: `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "normal" },
      body: encryptPayload(sub, JSON.stringify(payload)),
    });
    if (r.status === 404 || r.status === 410) return "gone";
    return r.ok ? "ok" : "error";
  } catch (e) { return "error"; }
}

export const validSub = (s) => !!(s && typeof s.endpoint === "string" && s.endpoint.length < 600 && /^https:\/\//.test(s.endpoint) && s.keys && typeof s.keys.p256dh === "string" && s.keys.p256dh.length < 200 && typeof s.keys.auth === "string" && s.keys.auth.length < 100);

// Alertes automatiques (appelées par la tâche planifiée) : stock bas et fin d'abonnement.
export async function runPushAlerts() {
  const db = sb();
  const vapid = await getVapid(db);
  const r = await fetch(`${db.URL_}/rest/v1/kv_store?key=like.push:*&select=key,value`, { headers: db.H });
  const rows = r.ok ? await r.json() : [];
  const reg = (await db.get("shops_registry")) || [];
  const stats = { shops: 0, sent: 0, removed: 0 };
  for (const row of rows) {
    const sid = row.key.slice("push:".length);
    const rec = row.value && Array.isArray(row.value.subs) ? row.value : { subs: [] };
    if (!rec.subs.length || sid === "TEST-MTE-DEV" || sid.startsWith("DEMO-")) continue;
    stats.shops += 1;
    const msgs = [];
    const products = await db.get(`products:${sid}`);
    const low = (Array.isArray(products) ? products : []).filter((p) => p && !p.isService && Number(p.stock) <= Number(p.threshold));
    const sig = low.map((p) => p.id).sort().join(",");
    if (low.length && (sig !== rec.stockSig || !rec.stockAt || Date.now() - rec.stockAt > 3 * 86400000)) {
      const names = low.slice(0, 4).map((p) => p.name).join(", ") + (low.length > 4 ? ` et ${low.length - 4} autre${low.length - 4 > 1 ? "s" : ""}` : "");
      msgs.push({ title: `⚠️ Stock bas (${low.length})`, body: names, url: "/" });
      rec.stockSig = sig; rec.stockAt = Date.now();
    }
    if (!low.length) { rec.stockSig = ""; }
    const shop = (Array.isArray(reg) ? reg : []).find((s) => s.code === sid);
    if (shop && !shop.lifetime && shop.subscriptionUntil) {
      const days = Math.ceil((new Date(shop.subscriptionUntil) - Date.now()) / 86400000);
      if ([7, 3, 1, 0].includes(days)) msgs.push({ title: days === 0 ? "⏳ Abonnement : dernier jour" : `⏳ Abonnement : ${days} jour${days > 1 ? "s" : ""} restant${days > 1 ? "s" : ""}`, body: "Renouvelle pour ne pas perdre l'accès à ton registre.", url: "/" });
      else if (days === -1) msgs.push({ title: "🔒 Abonnement expiré", body: "Renouvelle pour retrouver l'accès à ton registre.", url: "/" });
    }
    if (!msgs.length) { await db.set(row.key, rec); continue; }
    const alive = [];
    for (const sub of rec.subs) {
      let gone = false;
      for (const m of msgs) {
        const s = await sendPush(vapid, sub, m);
        if (s === "ok") stats.sent += 1;
        if (s === "gone") { gone = true; break; }
      }
      if (gone) stats.removed += 1; else alive.push(sub);
    }
    rec.subs = alive;
    await db.set(row.key, rec);
  }
  return stats;
}
