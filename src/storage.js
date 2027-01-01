import { createClient } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

function requireSupabase() {
  if (!supabase) {
    throw new Error(
      "Supabase n'est pas configuré : renseigne VITE_SUPABASE_URL et VITE_SUPABASE_ANON_KEY (voir README.md)."
    );
  }
}

/**
 * Reproduit l'API du stockage d'artifact Claude (get/set/delete) pour que le
 * reste de l'application n'ait presque rien à changer.
 * - shared = false → donnée propre à cet appareil (localStorage). Utilisé
 *   uniquement pour retenir le code du commerce sur ce téléphone/ordinateur.
 * - shared = true  → donnée du commerce, synchronisée pour tous les
 *   appareils via une table Supabase (produits, ventes, vendeurs, etc.).
 */
// ---------- Accès serveur : toutes les données du commerce passent par /api/shop (session signée) ----------
const sessions = new Map(); // code du commerce -> { token, role, pid, name }
const opening = new Map(); // code du commerce -> promesse d'ouverture en cours
const shopOfKey = (key) => String(key).slice(String(key).lastIndexOf(":") + 1);
const emitLost = () => { try { window.dispatchEvent(new CustomEvent("mte-auth-lost")); } catch (e) {} };

async function shopCall(body) {
  let r;
  try { r = await fetch("/api/shop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); }
  catch (e) { throw Object.assign(new Error("Pas de connexion au serveur."), { status: 0 }); }
  let data = {};
  try { data = await r.json(); } catch (e) {}
  if (!r.ok) throw Object.assign(new Error(data.error || "Erreur serveur"), { status: r.status, code: data.code });
  return data;
}
async function openSession(shopId) {
  if (!opening.has(shopId)) {
    opening.set(shopId, shopCall({ action: "session", shopId }).then((d) => { const cur = sessions.get(shopId); sessions.set(shopId, { token: d.token, role: "open" }); return cur; }).finally(() => opening.delete(shopId)));
  }
  return opening.get(shopId);
}
// Appel avec session : ouvre la session si besoin, la renouvelle si elle a expiré.
async function authed(shopId, body, retried = false) {
  if (!sessions.has(shopId)) await openSession(shopId);
  const sess = sessions.get(shopId);
  try {
    const d = await shopCall({ ...body, token: sess.token });
    if (d.token && sessions.get(shopId) === sess) sessions.set(shopId, { ...sess, token: d.token });
    return d;
  } catch (e) {
    if (e.status === 401 && !retried) {
      const lost = sess.role !== "open";
      sessions.delete(shopId);
      await openSession(shopId);
      if (lost) emitLost();
      return authed(shopId, body, true);
    }
    throw e;
  }
}
const roleListeners = new Set();
const onRoleChange = (cb) => { roleListeners.add(cb); return () => roleListeners.delete(cb); };
const setRole = (shopId, d) => { sessions.set(shopId, { token: d.token, role: d.role || "gerant", pid: d.id, name: d.name }); roleListeners.forEach((f) => { try { f(); } catch (e) { /* non bloquant */ } }); };

async function get(key, shared = false) {
  if (!shared) {
    const value = localStorage.getItem(key);
    return value === null ? null : { key, value, shared: false };
  }
  const d = await authed(shopOfKey(key), { action: "kv", op: "get", key });
  if (d.value === null || d.value === undefined) return null;
  return { key, value: JSON.stringify(d.value), shared: true };
}

async function set(key, value, shared = false) {
  if (!shared) {
    localStorage.setItem(key, value);
    return { key, value, shared: false };
  }
  await authed(shopOfKey(key), { action: "kv", op: "set", key, value: JSON.parse(value) });
  return { key, value, shared: true };
}

async function del(key, shared = false) {
  if (!shared) {
    localStorage.removeItem(key);
    return { key, deleted: true, shared: false };
  }
  await authed(shopOfKey(key), { action: "kv", op: "del", key });
  return { key, deleted: true, shared: true };
}

// Connexions : le serveur vérifie les codes (les empreintes ne descendent jamais dans l'application).
async function login(shopId, who, pin, id, remember) {
  if (!sessions.has(shopId)) await openSession(shopId);
  const d = await shopCall({ action: "login", token: sessions.get(shopId).token, who, id, pin, remember: !!remember });
  setRole(shopId, d);
  return d; // { token, role, id, name, remember? }
}
async function resume(shopId, rememberToken) {
  const d = await shopCall({ action: "resume", token: rememberToken });
  setRole(shopId, d);
  return d;
}
async function setGerantPassword(shopId, next, current) {
  const d = await authed(shopId, { action: "setGerantPassword", next, current });
  setRole(shopId, { token: d.token, role: "gerant", name: "Gérant" });
  return d;
}
async function deleteShop(shopId, password, confirm) {
  return authed(shopId, { action: "deleteShop", password, confirm });
}
const premiumTrial = (shopId) => authed(shopId, { action: "premiumTrial" });
const pushKey = (shopId) => authed(shopId, { action: "pushKey" });
const pushSubscribe = (shopId, subscription) => authed(shopId, { action: "pushSubscribe", subscription });
const pushUnsubscribe = (shopId, endpoint) => authed(shopId, { action: "pushUnsubscribe", endpoint });
const pushTest = (shopId) => authed(shopId, { action: "pushTest" });
async function addPerson(shopId, kind, name, pin, commission) {
  return authed(shopId, { action: "addPerson", kind, name, pin, commission });
}
// Retour à une session sans rôle (déconnexion d'une personne).
function dropRole(shopId) { sessions.delete(shopId); }

/**
 * Photos des articles : stockées dans un espace Supabase Storage dédié
 * (bucket "product-photos", public en lecture) plutôt que dans les données
 * du produit elles-mêmes, pour ne jamais ralentir la synchronisation des
 * ventes/stock. L'image est redimensionnée côté appareil avant l'envoi pour
 * rester légère même avec une connexion lente.
 */
const PHOTOS_BUCKET = "product-photos";

function resizeImage(file, maxSize = 480, quality = 0.75) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Lecture de l'image impossible."));
    reader.onload = () => {
      img.onerror = () => reject(new Error("Image invalide."));
      img.onload = () => {
        let { width, height } = img;
        if (width > height && width > maxSize) {
          height = Math.round((height * maxSize) / width);
          width = maxSize;
        } else if (height > maxSize) {
          width = Math.round((width * maxSize) / height);
          height = maxSize;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Compression impossible."))), "image/jpeg", quality);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// L'envoi passe par le serveur : il donne une adresse d'envoi signée, valable seulement pour le dossier de ce commerce.
async function uploadToPhotosBucket(file, shopId, kind, productId) {
  requireSupabase();
  const blob = await resizeImage(file);
  const sign = await authed(shopId, { action: "photoSign", kind, productId });
  const { error } = await supabase.storage.from(PHOTOS_BUCKET).uploadToSignedUrl(sign.path, sign.token, blob, { contentType: "image/jpeg" });
  if (error) throw error;
  return sign.publicUrl;
}

async function uploadProductPhoto(file, shopId, productId) {
  return uploadToPhotosBucket(file, shopId, "product", productId);
}

/**
 * Logo du commerce (quincaillerie, boutique, bar, menuiserie...) : réutilise le
 * même espace de stockage que les photos d'articles (bucket "product-photos"),
 * sous un chemin dédié par commerce, pour éviter d'avoir à créer un deuxième
 * bucket Supabase.
 */
async function uploadShopLogo(file, shopId) {
  return uploadToPhotosBucket(file, shopId, "logo");
}

async function deletePhoto(url, shopId) {
  if (!url || !shopId) return;
  try { await authed(shopId, { action: "photoDelete", url }); } catch (e) { /* la suppression de l'ancienne photo n'est pas bloquante */ }
}

/**
 * Suppression complète d'un commerce (réservée au panneau développeur) :
 * toutes les lignes "nom:CODE" de la base + le dossier de photos du commerce.
 */
function assertShopCode(code) {
  if (!/^[A-Za-z0-9-]+$/.test(code || "")) throw new Error("Code de commerce invalide.");
}

async function deleteShopData(code) {
  assertShopCode(code);
  await authed(code, { action: "kv", op: "deleteAll", key: `x:${code}` }); // réservé aux commerces démo / test
}

// Le nettoyage des anciens commerces démo se fait depuis le panneau développeur (plus de liste publique des codes).
async function listCodesWithPrefix() { return []; }

export const storage = {
  get,
  set,
  delete: del,
  uploadProductPhoto,
  deleteProductPhoto: deletePhoto,
  uploadShopLogo,
  deleteShopLogo: deletePhoto,
  deleteShopData,
  listCodesWithPrefix,
  login,
  resume,
  setGerantPassword,
  deleteShop,
  premiumTrial,
  onRoleChange,
  pushKey,
  pushSubscribe,
  pushUnsubscribe,
  pushTest,
  addPerson,
  dropRole,
};
