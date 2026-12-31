/*
 * Envoi vers Évazion : module Obsidian pour un petit coffre de saisie sur iPhone.
 *
 * Rôle : chaque note .md du coffre est envoyée dans « 00 Boîte de réception » du dossier Évazion
 * sur Google Drive. Une note déjà envoyée et modifiée ensuite est mise à jour au même endroit
 * (même fichier Drive). Rien n'est jamais supprimé dans Drive. Dans le coffre de saisie, seules les
 * notes les plus récentes restent (5 par défaut) : les autres vont dans sa corbeille (dossier .trash),
 * une fois leur présence dans Drive vérifiée.
 *
 * Connexion : on réutilise celle de Drive View (alex-sherman/obsidian-drive-view, 0.1.1).
 *  - Dans le coffre Évazion (où Drive View est actif), le module ne fait qu'une chose : copier la
 *    connexion de Drive View dans le presse-papiers (commande ou bouton des réglages).
 *  - Dans le coffre de saisie, on la colle une fois. Le module tente aussi de la lire seul dans
 *    le dossier du coffre Évazion voisin.
 *
 * Légèreté : pas de base locale, pas de synchronisation dans l'autre sens. Un envoi part
 * 20 secondes après la dernière frappe, ou tout de suite quand Obsidian passe en arrière-plan.
 */
"use strict";

const obsidian = require("obsidian");

const LOG = "[Envoi vers Évazion]";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const DRIVE_VIEW_WORKER = "https://drive-view-auth.alexgshm.workers.dev";
const DRIVE_VIEW_ID = "drive-view";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const EXPORT_TYPE = "envoi-evazion-connexion";

// Copie du modèle « 3 Ressources/Modèles/Ressource.md » d'Évazion (appliqué par Templater là-bas).
// {{date}} est remplacé par la date du jour au format AAAA-MM-JJ.
const RESSOURCE_TEMPLATE = [
  "---",
  "resume:",
  "créé: \"{{date}}\"",
  "format: []",
  "sujet: []",
  "méthode: []",
  "aréa: []",
  "casquette: []",
  "personnes: []",
  "---",
  ""
].join("\n");

// Propriétés dont les valeurs sont des pages d'Évazion : « sujet » propose les pages de « Domaines/Sujet ».
const DOMAINS = "Domaines";
const DOMAIN_FOLDERS = { format: "Format", sujet: "Sujet", "méthode": "Méthode", "aréa": "Aréa", casquette: "Casquette", personnes: "Personne" };
// Tout autre dossier de « Domaines » devient une propriété de plus : « Domaines/Humeur » donne « humeur ».
// Noms déjà pris par Obsidian ou par Évazion, jamais utilisés pour une propriété ajoutée ainsi.
const TAKEN_PROPS = ["resume", "résumé", "créé", "type", "tags", "tag", "aliases", "alias", "cssclasses", "cssclass", "position", "état", "statut", "dossier parent", "dossier enfant", "fichier"];
const VALUES_EVERY = 60 * 60 * 1000; // une lecture de la liste par heure au plus

const DEFAULTS = {
  connection: null, // { custom, clientId, clientSecret, refreshToken, accessToken, tokenExpiresAt, rootFolderId }
  sourceVault: "Évazion",
  rootFolderName: "Évazion",
  inboxName: "00 Boîte de réception",
  inboxId: "",
  delaySec: 20,
  showNotice: true,
  keep: 5, // notes gardées dans le coffre de saisie, 0 = toutes
  useTemplate: true,
  template: RESSOURCE_TEMPLATE,
  values: { root: "", names: {}, at: 0 }, // pages de Domaines dans Évazion : dossier -> noms
  sent: {}, // chemin local -> { id, mtime }
  framed: {}, // chemin local -> true : note déjà passée par le modèle (ou antérieure à la 0.1.3)
  framedSeeded: false // vrai une fois les notes déjà présentes marquées comme « anciennes »
};

// ---------------------------------------------------------------------------
// Fonctions pures
// ---------------------------------------------------------------------------

function q(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

// Lit une connexion collée : export de ce module, ou data.json de Drive View tel quel.
function parseConnection(text) {
  let raw;
  try {
    raw = JSON.parse(String(text || "").trim());
  } catch (e) {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  if (raw.type === EXPORT_TYPE && raw.connection) raw = raw.connection;
  const custom = raw.custom !== undefined ? Boolean(raw.custom) : Boolean(raw.useCustomCredentials);
  const conn = {
    custom,
    clientId: raw.clientId || raw.customClientId || "",
    clientSecret: raw.clientSecret || raw.customClientSecret || "",
    refreshToken: raw.refreshToken || "",
    accessToken: raw.accessToken || "",
    tokenExpiresAt: Number(raw.tokenExpiresAt) || 0,
    rootFolderId: raw.rootFolderId || ""
  };
  if (!conn.refreshToken) return null;
  if (conn.custom && (!conn.clientId || !conn.clientSecret)) return null;
  return conn;
}

function connectionFromDriveView(settings) {
  if (!settings) return null;
  return parseConnection(JSON.stringify(settings));
}

function splitName(name) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

function isNote(file, configDir) {
  if (!file || file.extension !== "md" || file.children !== undefined) return false;
  return !(file.path === configDir || file.path.startsWith(configDir + "/"));
}

// Nom donné par défaut par Obsidian à une nouvelle note (« Sans titre », « Sans titre 2 »…).
function isUntitled(file) {
  return /^(sans titre|untitled)( \d+)?$/i.test(file.basename.trim());
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Vrai si le texte commence déjà par des propriétés (bloc --- … ---, même vide).
function hasProperties(text) {
  return /^﻿?---\r?\n([\s\S]*?\r?\n)?---[ \t]*(\r?\n|$)/.test(text);
}

// Le texte se termine toujours par un retour à la ligne : sinon la première ligne de la note se collerait
// aux trois tirets et les propriétés ne seraient plus lues.
function renderTemplate(template, added) {
  const text = withProps(String(template || ""), added || []).replace(/\{\{date\}\}/g, today());
  return !text || text.endsWith("\n") ? text : text + "\n";
}

// Ancien bloc « sommaire » du modèle, retiré de toutes les pages d'Évazion.
function withoutToc(text) {
  return String(text || "").replace(/^```sommaire[ \t]*\r?\n```[ \t]*(\r?\n|$)/m, "");
}

function nameKey(name) {
  return String(name).normalize("NFC").trim().toLowerCase();
}

// Propriété ajoutée par un dossier de « Domaines », ou null s'il a déjà la sienne ou si son nom ne convient pas.
function addedProp(folder) {
  const key = nameKey(folder);
  if (!/^\p{L}[\p{L}\p{N} _'’-]*$/u.test(key) || TAKEN_PROPS.includes(key)) return null;
  if (Object.prototype.hasOwnProperty.call(DOMAIN_FOLDERS, key)) return null;
  return Object.values(DOMAIN_FOLDERS).some((n) => nameKey(n) === key) ? null : key;
}

// Dossier de Domaines d'une propriété, ou null. « names » : liste lue dans Évazion, dossier -> noms.
function domainFolderOf(prop, names) {
  const key = nameKey(prop);
  if (Object.prototype.hasOwnProperty.call(DOMAIN_FOLDERS, key)) return DOMAIN_FOLDERS[key];
  return Object.keys(names || {}).find((folder) => addedProp(folder) === key) || null;
}

// Ajoute au modèle les propriétés qui lui manquent, vides, à la fin de ses propriétés.
function withProps(template, props) {
  const m = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(template);
  if (!m) return template;
  const present = new Set(m[2].split(/\r?\n/).map((l) => /^["']?([^\s"'][^:"']*)["']?\s*:/.exec(l)).filter(Boolean).map((x) => nameKey(x[1])));
  const lines = props.filter((p) => !present.has(nameKey(p))).map((p) => `\n${p}: []`);
  return lines.length ? m[1] + m[2] + lines.join("") + m[3] + template.slice(m[0].length) : template;
}

// Même texte, sans les propriétés vides de son en-tête.
function withoutEmptyProps(text) {
  return text.replace(/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/, (all, open, body, close) => {
    const lines = body.split(/\r?\n/);
    // « prop: » suivie de lignes en retrait ou de tirets porte une valeur.
    const kept = lines.filter((l, i) => !(/^\S[^:]*:\s*(\[\s*\])?\s*$/.test(l) && !/^(\s+\S|-(\s|$))/.test(lines[i + 1] || "")));
    return open + kept.join("\n") + close;
  });
}

// Relie les valeurs connues à leur page d'Évazion : « IA » devient « [[02 Domaines/Sujet/IA|IA]] ».
// Une valeur inconnue, un lien et tout le reste de la note ne changent pas.
function linkValues(text, linkOf, names) {
  const m = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!m) return text;
  let props;
  try {
    props = obsidian.parseYaml(m[2]);
  } catch (e) {
    return text;
  }
  if (!props || typeof props !== "object" || Array.isArray(props)) return text;
  const lines = m[2].split(/\r?\n/);
  let changed = false;
  for (const prop of Object.keys(props)) {
    const folder = domainFolderOf(prop, names);
    if (!folder) continue;
    const values = Array.isArray(props[prop]) ? props[prop] : [props[prop]];
    if (!values.length || values.some((v) => typeof v !== "string")) continue;
    const linked = values.map((v) => linkOf(folder, v) || v);
    if (linked.every((v, i) => v === values[i])) continue;
    const start = lines.findIndex((l) => l.startsWith(`${prop}:`) || l.startsWith(`"${prop}":`) || l.startsWith(`'${prop}':`));
    if (start === -1) continue;
    let end = start + 1;
    while (end < lines.length && (/^\s/.test(lines[end]) || /^-(\s|$)/.test(lines[end]) || lines[end] === "")) end++;
    lines.splice(start, end - start, `${prop}:`, ...linked.map((v) => `  - ${JSON.stringify(v)}`));
    changed = true;
  }
  return changed ? m[1] + lines.join("\n") + m[3] + text.slice(m[0].length) : text;
}

// Nom de fichier possible à partir d'une ligne de texte : sans les caractères interdits par
// Obsidian ou iOS, sans « # » de titre, espaces resserrés, longueur raisonnable.
function cleanTitle(line) {
  return String(line || "")
    .normalize("NFC")
    .replace(/^#+\s*/, "")
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 120)
    .trim();
}

function looseKey(s) {
  return String(s || "").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

// Note rapide du Centre de contrôle : nom « 202612091906 Première ligne », texte qui recommence
// par cette première ligne. Renvoie le titre à donner au fichier et le texte sans la première
// ligne répétée. Renvoie null si ce n'est pas une note rapide.
function splitQuickNote(basename, text) {
  const m = /^\d{12,14}\s+(.*)$/.exec(String(basename).normalize("NFC"));
  if (!m) return null;
  const suffix = m[1].trim();
  const lines = String(text).replace(/^﻿/, "").split(/\r?\n/);
  const firstIdx = lines.findIndex((l) => l.trim() !== "");
  if (firstIdx >= 0) {
    const first = lines[firstIdx];
    const key = looseKey(suffix);
    // La première ligne est bien celle qui a donné son nom au fichier (éventuellement raccourci).
    if (key && looseKey(first).startsWith(key)) {
      const title = cleanTitle(first) || cleanTitle(suffix);
      let rest = lines.slice(firstIdx + 1);
      while (rest.length && rest[0].trim() === "") rest = rest.slice(1);
      return { title, body: rest.join("\n"), removed: true };
    }
  }
  return { title: cleanTitle(suffix), body: String(text), removed: false };
}

// Vrai si la note ne contient que le modèle, quelle que soit sa date : rien n'a encore été écrit.
// Les propriétés vides ne comptent pas : le modèle en gagne quand un dossier est ajouté à « Domaines ».
function isTemplateOnly(text, template) {
  if (!template || !template.trim()) return false;
  const pattern = withoutEmptyProps(withoutToc(template).trim())
    .split("{{date}}")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\d{4}-\\d{2}-\\d{2}");
  return new RegExp(`^${pattern}$`).test(withoutEmptyProps(withoutToc(text).trim()));
}

// ---------------------------------------------------------------------------
// Accès Google Drive
// ---------------------------------------------------------------------------

class Drive {
  constructor(plugin) {
    this.plugin = plugin;
  }

  get conn() {
    return this.plugin.settings.connection;
  }

  async token() {
    const c = this.conn;
    if (!c) throw new Error("Pas de connexion Drive. Ouvrez les réglages du module pour la coller.");
    if (c.accessToken && c.tokenExpiresAt > Date.now() + 60000) return c.accessToken;
    let res;
    if (c.custom) {
      const body = new URLSearchParams({
        client_id: c.clientId,
        client_secret: c.clientSecret,
        refresh_token: c.refreshToken,
        grant_type: "refresh_token"
      }).toString();
      res = await obsidian.requestUrl({ url: GOOGLE_TOKEN, method: "POST", contentType: "application/x-www-form-urlencoded", body, throw: false });
    } else {
      res = await obsidian.requestUrl({
        url: `${DRIVE_VIEW_WORKER}/refresh`,
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ refresh_token: c.refreshToken }),
        throw: false
      });
    }
    if (res.status >= 400) throw new Error(`Connexion Drive refusée (${res.status}). Recollez la connexion depuis Évazion.`);
    const j = res.json || {};
    const access = j.access_token || j.accessToken;
    if (!access) throw new Error("Réponse inattendue lors du renouvellement de la connexion.");
    const expiresIn = Number(j.expires_in || j.expiresIn) || 3000;
    c.accessToken = access;
    c.tokenExpiresAt = Number(j.expires_at || j.tokenExpiresAt) || Date.now() + expiresIn * 1000;
    if (j.refresh_token || j.refreshToken) c.refreshToken = j.refresh_token || j.refreshToken;
    await this.plugin.saveSettings();
    return access;
  }

  async request(params, retry = true) {
    const token = await this.token();
    const res = await obsidian.requestUrl(Object.assign({}, params, {
      headers: Object.assign({ Authorization: `Bearer ${token}` }, params.headers || {}),
      throw: false
    }));
    if (res.status === 401 && retry) {
      this.conn.accessToken = "";
      this.conn.tokenExpiresAt = 0;
      return this.request(params, false);
    }
    return res;
  }

  async list(query, fields = "files(id,name)") {
    const url = `${DRIVE_API}/files?q=${encodeURIComponent(query)}&fields=${encodeURIComponent(fields)}&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true`;
    const res = await this.request({ url, method: "GET" });
    if (res.status >= 400) throw new Error(`Recherche Drive impossible (${res.status}).`);
    return (res.json && res.json.files) || [];
  }

  async rootId() {
    if (this.conn && this.conn.rootFolderId) return this.conn.rootFolderId;
    const name = this.plugin.settings.rootFolderName;
    const roots = await this.list(`name = '${q(name)}' and mimeType = '${FOLDER_MIME}' and 'root' in parents and trashed = false`);
    if (!roots.length) throw new Error(`Dossier « ${name} » introuvable dans Google Drive.`);
    return roots[0].id;
  }

  // Tous les résultats d'une recherche, page par page.
  async listAll(query, fields) {
    const out = [];
    let token = "";
    do {
      const url = `${DRIVE_API}/files?q=${encodeURIComponent(query)}&fields=${encodeURIComponent(`nextPageToken,files(${fields})`)}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
      const res = await this.request({ url, method: "GET" });
      if (res.status >= 400) throw new Error(`Recherche Drive impossible (${res.status}).`);
      out.push(...((res.json && res.json.files) || []));
      token = (res.json && res.json.nextPageToken) || "";
    } while (token);
    return out;
  }

  // Pages de « Domaines » dans Évazion : { root: "02 Domaines", names: { Sujet: ["IA", …] } }. Lecture seule.
  async domainValues() {
    const folders = `mimeType = '${FOLDER_MIME}' and trashed = false`;
    const domains = (await this.listAll(`'${q(await this.rootId())}' in parents and ${folders}`, "id,name"))
      .find((f) => nameKey(f.name).replace(/^\d+\s+/, "") === nameKey(DOMAINS));
    if (!domains) throw new Error(`Dossier « ${DOMAINS} » introuvable dans Évazion.`);
    const known = new Map(Object.values(DOMAIN_FOLDERS).map((n) => [nameKey(n), n]));
    const byId = new Map();
    const names = {};
    for (const f of await this.listAll(`'${q(domains.id)}' in parents and ${folders}`, "id,name")) {
      const name = known.get(nameKey(f.name)) || (addedProp(f.name) ? f.name.normalize("NFC") : null);
      if (!name) continue;
      byId.set(f.id, name);
      names[name] = [];
    }
    if (byId.size) {
      const parents = [...byId.keys()].map((id) => `'${q(id)}' in parents`).join(" or ");
      for (const f of await this.listAll(`(${parents}) and trashed = false`, "name,parents")) {
        const folder = byId.get((f.parents || [])[0]);
        if (folder && /\.md$/i.test(f.name)) names[folder].push(f.name.replace(/\.md$/i, "").normalize("NFC"));
      }
    }
    for (const list of Object.values(names)) list.sort((a, b) => a.localeCompare(b, "fr"));
    return { root: domains.name.normalize("NFC"), names };
  }

  async inboxId() {
    const s = this.plugin.settings;
    if (s.inboxId) return s.inboxId;
    const rootId = await this.rootId();
    const found = await this.list(`name = '${q(s.inboxName)}' and mimeType = '${FOLDER_MIME}' and '${q(rootId)}' in parents and trashed = false`);
    if (!found.length) {
      throw new Error(`Dossier « ${s.inboxName} » introuvable dans Évazion. Si Drive View utilise l'accès limité de Google, il ne voit pas ce dossier.`);
    }
    s.inboxId = found[0].id;
    await this.plugin.saveSettings();
    return s.inboxId;
  }

  // Nom libre dans la boîte de réception : « Note.md », sinon « Note (2).md », etc.
  async freeName(parentId, name) {
    const [base, ext] = splitName(name);
    const taken = new Set(
      (await this.list(`'${q(parentId)}' in parents and name contains '${q(base)}' and trashed = false`)).map((f) => f.name)
    );
    if (!taken.has(name)) return name;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base} (${i})${ext}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base} ${Date.now()}${ext}`;
  }

  async create(parentId, name, text) {
    const boundary = "envoi" + Date.now().toString(36);
    const meta = JSON.stringify({ name, parents: [parentId], mimeType: "text/markdown" });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: text/markdown; charset=UTF-8\r\n\r\n${text}\r\n--${boundary}--`;
    const res = await this.request({
      url: `${UPLOAD_API}/files?uploadType=multipart&fields=id,name&supportsAllDrives=true`,
      method: "POST",
      contentType: `multipart/related; boundary=${boundary}`,
      body: new TextEncoder().encode(body).buffer
    });
    if (res.status >= 400) throw new Error(`Envoi refusé par Google Drive (${res.status}).`);
    return res.json;
  }

  // Renvoie false si le fichier n'existe plus dans Drive.
  async update(id, text) {
    const res = await this.request({
      url: `${UPLOAD_API}/files/${encodeURIComponent(id)}?uploadType=media&fields=id&supportsAllDrives=true`,
      method: "PATCH",
      contentType: "text/markdown; charset=UTF-8",
      body: new TextEncoder().encode(text).buffer
    });
    if (res.status === 404) return false;
    if (res.status >= 400) throw new Error(`Mise à jour refusée par Google Drive (${res.status}).`);
    return true;
  }

  // La note est-elle dans Drive ? Une note mise à la corbeille là-bas compte : elle y est arrivée.
  async has(id) {
    const res = await this.request({ url: `${DRIVE_API}/files/${encodeURIComponent(id)}?fields=id&supportsAllDrives=true`, method: "GET" });
    if (res.status === 404) return false;
    if (res.status >= 400) throw new Error(`Vérification refusée par Google Drive (${res.status}).`);
    return Boolean(res.json && res.json.id);
  }

  async rename(id, name) {
    const res = await this.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(id)}?fields=id&supportsAllDrives=true`,
      method: "PATCH",
      contentType: "application/json; charset=UTF-8",
      body: JSON.stringify({ name })
    });
    return res.status < 400;
  }
}

// ---------------------------------------------------------------------------
// Fenêtre pour coller la connexion
// ---------------------------------------------------------------------------

class PasteModal extends obsidian.Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Coller la connexion Drive" });
    contentEl.createEl("p", { text: "Dans le coffre Évazion, lancez « Copier la connexion Drive View ». Revenez ici et touchez « Coller »." });
    const area = contentEl.createEl("textarea", { attr: { rows: "4", style: "width:100%" } });
    const row = contentEl.createDiv({ attr: { style: "display:flex;gap:8px;margin-top:8px" } });
    const paste = row.createEl("button", { text: "Coller" });
    const save = row.createEl("button", { text: "Enregistrer", cls: "mod-cta" });
    paste.onclick = async () => {
      try {
        area.value = await navigator.clipboard.readText();
      } catch (e) {
        new obsidian.Notice("Collage automatique impossible. Collez à la main dans le champ.");
      }
    };
    save.onclick = async () => {
      if (await this.plugin.useConnection(parseConnection(area.value))) {
        try { await navigator.clipboard.writeText(""); } catch (e) { /* sans gravité */ }
        this.close();
      }
    };
  }
  onClose() {
    this.contentEl.empty();
  }
}

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

class SettingsTab extends obsidian.PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }
  display() {
    const p = this.plugin;
    const s = p.settings;
    const el = this.containerEl;
    el.empty();

    if (p.isSourceVault()) {
      el.createEl("p", { text: "Drive View est actif dans ce coffre. Ici, le module sert seulement à copier sa connexion pour le coffre de saisie. Aucune note n'est envoyée depuis ce coffre." });
      new obsidian.Setting(el)
        .setName("Copier la connexion Drive View")
        .setDesc("Puis ouvrez le coffre de saisie et collez-la dans les réglages du module.")
        .addButton((b) => b.setButtonText("Copier").setCta().onClick(() => p.copyDriveViewConnection()));
      return;
    }

    const sentCount = Object.keys(s.sent).length;
    const seen = p.app.vault.getMarkdownFiles().filter((f) => isNote(f, p.app.vault.configDir)).length;
    el.createEl("p", {
      text: s.connection
        ? `Connexion Drive enregistrée. ${sentCount} note(s) envoyée(s) depuis ce coffre.`
        : "Aucune connexion Drive. Importez-la depuis Évazion ci-dessous."
    });
    el.createEl("p", { text: `Coffre « ${p.app.vault.getName()} » : ${seen} note(s) vue(s) par le module. Version ${p.manifest.version}.` });
    if (p.lastError) el.createEl("p", { text: `Dernière erreur : ${p.lastError}`, attr: { style: "color:var(--text-error)" } });

    new obsidian.Setting(el)
      .setName("Lire la connexion dans le coffre Évazion")
      .setDesc("Essaie de lire seul la connexion de Drive View dans le coffre voisin.")
      .addButton((b) => b.setButtonText("Lire").onClick(async () => {
        await p.importFromSibling(true);
        this.display();
      }));
    new obsidian.Setting(el)
      .setName("Coller la connexion")
      .setDesc("Si la lecture ne marche pas : copiez-la depuis Évazion puis collez-la ici.")
      .addButton((b) => b.setButtonText("Coller").setCta().onClick(() => new PasteModal(p).open()));
    new obsidian.Setting(el)
      .setName("Nom du coffre Évazion sur cet iPhone")
      .addText((t) => t.setValue(s.sourceVault).onChange(async (v) => {
        s.sourceVault = v.trim() || DEFAULTS.sourceVault;
        await p.saveSettings();
      }));
    new obsidian.Setting(el)
      .setName("Délai avant envoi (secondes)")
      .setDesc("Temps sans frappe avant l'envoi. L'envoi part aussi quand vous quittez Obsidian.")
      .addText((t) => t.setValue(String(s.delaySec)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n >= 5 && n <= 600) {
          s.delaySec = n;
          await p.saveSettings();
        }
      }));
    new obsidian.Setting(el)
      .setName("Notes gardées dans ce coffre")
      .setDesc("Seules les dernières notes créées restent ici. Les autres sont retirées du téléphone une fois bien arrivées dans Évazion, où elles ne bougent pas. 0 pour tout garder.")
      .addText((t) => t.setValue(String(s.keep)).onChange(async (v) => {
        if (!/^\d{1,3}$/.test(v.trim())) return;
        s.keep = Number(v);
        await p.saveSettings();
      }));
    new obsidian.Setting(el)
      .setName("Message après chaque envoi")
      .addToggle((t) => t.setValue(s.showNotice).onChange(async (v) => {
        s.showNotice = v;
        await p.saveSettings();
      }));
    new obsidian.Setting(el)
      .setName("Modèle Ressource sur chaque nouvelle note")
      .setDesc("Remplit chaque nouvelle note avec le même modèle que dans Évazion. Une nouvelle note déjà écrite sans propriétés (note rapide) reçoit le modèle au-dessus de son texte. Pour une note rapide, la première ligne devient le nom de la note, sans le numéro, et n'est plus répétée dans le texte. Les notes plus anciennes ne sont jamais touchées.")
      .addToggle((t) => t.setValue(s.useTemplate).onChange(async (v) => {
        s.useTemplate = v;
        await p.saveSettings();
      }));
    new obsidian.Setting(el)
      .setName("Texte du modèle")
      .setDesc("{{date}} devient la date du jour.")
      .addTextArea((t) => {
        t.setValue(s.template).onChange(async (v) => {
          s.template = v;
          await p.saveSettings();
        });
        t.inputEl.rows = 8;
        t.inputEl.style.width = "100%";
      })
      .addExtraButton((b) => b.setIcon("rotate-ccw").setTooltip("Remettre le modèle Ressource").onClick(async () => {
        s.template = RESSOURCE_TEMPLATE;
        await p.saveSettings();
        this.display();
      }));
    new obsidian.Setting(el)
      .setName("Envoyer maintenant")
      .addButton((b) => b.setButtonText("Envoyer").onClick(async () => {
        await p.flush(true);
        this.display();
      }));
    new obsidian.Setting(el)
      .setName("Oublier la connexion")
      .addButton((b) => b.setButtonText("Oublier").setWarning().onClick(async () => {
        s.connection = null;
        s.inboxId = "";
        await p.saveSettings();
        this.display();
      }));
  }
}

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

class EnvoiEvazionPlugin extends obsidian.Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.settings.template = withoutToc(this.settings.template);
    if (!this.settings.sent || typeof this.settings.sent !== "object") this.settings.sent = {};
    if (!this.settings.framed || typeof this.settings.framed !== "object") this.settings.framed = {};
    this.drive = new Drive(this);
    this.timer = null;
    this.running = null;
    this.again = false;
    this.lastError = "";
    this.addSettingTab(new SettingsTab(this));
    this.suggestValues();

    this.addCommand({
      id: "copier-connexion",
      name: "Copier la connexion Drive View",
      checkCallback: (checking) => {
        if (!this.isSourceVault()) return false;
        if (!checking) this.copyDriveViewConnection();
        return true;
      }
    });
    this.addCommand({
      id: "coller-connexion",
      name: "Coller la connexion Drive",
      checkCallback: (checking) => {
        if (this.isSourceVault()) return false;
        if (!checking) new PasteModal(this).open();
        return true;
      }
    });
    this.addCommand({
      id: "relire-valeurs",
      name: "Relire les valeurs d'Évazion",
      checkCallback: (checking) => {
        if (this.isSourceVault() || !this.settings.connection) return false;
        if (!checking) this.refreshValues(true);
        return true;
      }
    });
    this.addCommand({
      id: "envoyer-maintenant",
      name: "Envoyer les notes maintenant",
      checkCallback: (checking) => {
        if (this.isSourceVault()) return false;
        if (!checking) this.flush(true);
        return true;
      }
    });

    this.app.workspace.onLayoutReady(() => {
      if (this.isSourceVault()) return;
      const cfg = this.app.vault.configDir;
      // Première ouverture de la 0.1.3 : toutes les notes déjà là sont « anciennes » et ne
      // recevront jamais le modèle. Seules les notes créées ensuite le reçoivent.
      if (!this.settings.framedSeeded) {
        for (const f of this.app.vault.getMarkdownFiles()) {
          if (isNote(f, cfg)) this.settings.framed[f.path] = true;
        }
        this.settings.framedSeeded = true;
        this.saveSettings();
      }
      this.registerEvent(this.app.vault.on("create", (f) => {
        if (!isNote(f, cfg)) return;
        window.setTimeout(() => this.frameNote(f), 150);
        this.schedule();
      }));
      this.registerEvent(this.app.vault.on("modify", (f) => isNote(f, cfg) && this.schedule()));
      this.registerEvent(this.app.vault.on("rename", (f, oldPath) => this.onRename(f, oldPath)));
      this.registerEvent(this.app.vault.on("delete", (f) => this.onDelete(f)));
      // iOS suspend Obsidian peu après le passage en arrière-plan : on envoie tout de suite.
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "hidden") this.flush(false);
        else {
          this.schedule(2000);
          this.refreshValues();
        }
      });
      // Reprise des envois en échec (pas de réseau, par exemple).
      this.registerInterval(window.setInterval(() => this.flush(false), 5 * 60 * 1000));
      (async () => {
        // Notes créées pendant qu'Obsidian était fermé (note rapide qui ouvre l'app, par exemple).
        await this.frameNew();
        if (!this.settings.connection) await this.importFromSibling(false);
        this.schedule(3000);
        await this.refreshValues();
      })();
    });
  }

  onunload() {
    if (this.timer) window.clearTimeout(this.timer);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // Garde-fou : dans Évazion lui-même (Drive View actif, ou coffre du même nom, sur iPhone comme
  // sur Mac), aucune note n'est envoyée. Sinon tout le coffre partirait dans sa boîte de réception.
  isSourceVault() {
    const ap = this.app.plugins;
    if (ap && ap.enabledPlugins && ap.enabledPlugins.has(DRIVE_VIEW_ID)) return true;
    const name = this.app.vault.getName();
    return name === this.settings.sourceVault || name === this.settings.rootFolderName;
  }

  // --- Connexion -----------------------------------------------------------

  async copyDriveViewConnection() {
    const dv = this.app.plugins.plugins[DRIVE_VIEW_ID];
    const conn = connectionFromDriveView(dv && dv.settings);
    if (!conn) {
      new obsidian.Notice("Drive View n'est pas connecté à Google Drive dans ce coffre.");
      return;
    }
    conn.accessToken = "";
    conn.tokenExpiresAt = 0;
    try {
      await navigator.clipboard.writeText(JSON.stringify({ type: EXPORT_TYPE, connection: conn }));
      new obsidian.Notice("Connexion copiée. Ouvrez le coffre de saisie et collez-la.");
    } catch (e) {
      new obsidian.Notice("Copie impossible dans le presse-papiers.");
    }
  }

  // Tente de lire data.json de Drive View dans le coffre voisin (fonctionne si iOS le permet).
  async importFromSibling(verbose) {
    const s = this.settings;
    const rel = `../${s.sourceVault}/${this.app.vault.configDir}/plugins/${DRIVE_VIEW_ID}/data.json`;
    let conn = null;
    try {
      conn = parseConnection(await this.app.vault.adapter.read(rel));
    } catch (e) {
      console.log(LOG, "lecture du coffre voisin impossible", e);
    }
    if (!conn) {
      if (verbose) new obsidian.Notice("Lecture impossible. Utilisez « Coller la connexion ».");
      return false;
    }
    return this.useConnection(conn);
  }

  async useConnection(conn) {
    if (!conn) {
      new obsidian.Notice("Ce texte n'est pas une connexion Drive valide.");
      return false;
    }
    const previous = this.settings.connection;
    this.settings.connection = conn;
    this.settings.inboxId = "";
    try {
      await this.drive.inboxId();
    } catch (e) {
      this.settings.connection = previous;
      new obsidian.Notice(`Connexion non retenue : ${e.message}`, 10000);
      return false;
    }
    await this.saveSettings();
    new obsidian.Notice("Connexion Drive prête. Vos notes partiront dans la boîte de réception d'Évazion.");
    this.schedule(1000);
    return true;
  }

  // --- Valeurs proposées ----------------------------------------------------

  // Dans une propriété, Obsidian propose les valeurs déjà écrites dans ce coffre. On y ajoute les pages de
  // « Domaines » d'Évazion. Méthode interne d'Obsidian : si elle disparaît un jour, rien ne change.
  suggestValues() {
    const mc = this.app.metadataCache;
    const original = mc.getFrontmatterPropertyValuesForKey;
    if (typeof original !== "function") return;
    const own = Object.prototype.hasOwnProperty.call(mc, "getFrontmatterPropertyValuesForKey");
    const plugin = this;
    const patched = function (key) {
      return plugin.withValues(key, original.call(this, key) || []);
    };
    mc.getFrontmatterPropertyValuesForKey = patched;
    this.register(() => {
      if (mc.getFrontmatterPropertyValuesForKey !== patched) return;
      if (own) mc.getFrontmatterPropertyValuesForKey = original;
      else delete mc.getFrontmatterPropertyValuesForKey;
    });
  }

  withValues(prop, values) {
    const folder = domainFolderOf(prop || "", this.settings.values.names);
    const names = (folder && this.settings.values.names[folder]) || [];
    if (!names.length || this.isSourceVault()) return values;
    const known = new Set(names.map(nameKey));
    return names.concat(values.filter((v) => !known.has(nameKey(v)))).sort((a, b) => String(a).localeCompare(String(b), "fr"));
  }

  // Propriétés ajoutées par les dossiers de « Domaines » qui ne sont pas dans le modèle d'origine.
  addedProps() {
    return Object.keys(this.settings.values.names).map(addedProp).filter(Boolean);
  }

  // Lien vers la page d'Évazion qui porte ce nom, ou null.
  linkOf(folder, name) {
    const { root, names } = this.settings.values;
    const page = (names[folder] || []).find((n) => nameKey(n) === nameKey(name));
    return page && root ? `[[${root}/${folder}/${page}|${page}]]` : null;
  }

  // Relit la liste dans Évazion. Sans réseau, la dernière liste connue reste proposée.
  async refreshValues(verbose) {
    const s = this.settings;
    if (this.isSourceVault() || !s.connection || this.reading) return;
    if (!verbose && Date.now() - s.values.at < VALUES_EVERY) return;
    this.reading = true;
    try {
      s.values = Object.assign(await this.drive.domainValues(), { at: Date.now() });
      await this.saveSettings();
      if (verbose) new obsidian.Notice(`${Object.values(s.values.names).reduce((n, l) => n + l.length, 0)} valeurs d'Évazion proposées dans les propriétés.`);
    } catch (e) {
      console.warn(LOG, "valeurs d'Évazion non relues", e);
      if (verbose) new obsidian.Notice(`Valeurs non relues : ${e.message}`, 8000);
    } finally {
      this.reading = false;
    }
  }

  // --- Modèle --------------------------------------------------------------

  // Applique le modèle Ressource à une note nouvelle, une seule fois :
  //  - note vide : elle reçoit le modèle (comme Templater dans Évazion) ;
  //  - note déjà écrite sans propriétés (note rapide du Centre de contrôle) : le modèle est
  //    ajouté au-dessus, le texte reste tel quel ;
  //  - note qui a déjà des propriétés : rien ne change.
  // Les notes antérieures à la 0.1.3 sont marquées au premier lancement et jamais touchées.
  //  - note rapide (« 202612091906 Titre ») : la première ligne devient le nom du fichier, sans
  //    le numéro, et elle est retirée du texte.
  async frameNote(file) {
    const s = this.settings;
    if (!(file instanceof obsidian.TFile) || !isNote(file, this.app.vault.configDir)) return;
    if (s.framed[file.path]) return;
    try {
      if (!this.app.vault.getAbstractFileByPath(file.path)) return;
      const withTemplate = s.useTemplate && s.template && s.template.trim();
      let quick = null;
      await this.app.vault.process(file, (data) => {
        quick = null;
        if (hasProperties(data)) return data;
        quick = splitQuickNote(file.basename, data);
        const body = quick ? quick.body : data;
        if (!withTemplate) return body;
        const head = renderTemplate(s.template, this.addedProps());
        return body.trim() ? head + body : head;
      });
      if (quick && quick.title) await this.renameQuick(file, quick.title);
    } catch (e) {
      console.warn(LOG, "modèle non appliqué", e);
    } finally {
      if (this.app.vault.getAbstractFileByPath(file.path)) {
        s.framed[file.path] = true;
        await this.saveSettings();
      }
    }
  }

  // Renomme la note rapide avec son titre. Si le nom est déjà pris : « Titre 2 », « Titre 3 »…
  async renameQuick(file, title) {
    const dir = file.parent && file.parent.path && file.parent.path !== "/" ? file.parent.path + "/" : "";
    let target = `${dir}${title}.md`;
    for (let i = 2; i < 1000; i++) {
      const other = this.app.vault.getAbstractFileByPath(target);
      if (!other || other === file) break;
      target = `${dir}${title} ${i}.md`;
    }
    if (target === file.path) return;
    await this.app.fileManager.renameFile(file, target);
  }

  async frameNew() {
    const cfg = this.app.vault.configDir;
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (isNote(f, cfg) && !this.settings.framed[f.path]) await this.frameNote(f);
    }
  }

  // --- Envois --------------------------------------------------------------

  schedule(ms) {
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.flush(false);
    }, ms === undefined ? this.settings.delaySec * 1000 : ms);
  }

  // Une seule passe à la fois. Une demande pendant une passe en relance une juste après.
  flush(verbose) {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.sendPending(verbose);
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  async sendPending(verbose) {
    const s = this.settings;
    if (this.isSourceVault()) return;
    // Le modèle passe avant l'envoi, pour que la note arrive dans Évazion avec ses propriétés.
    await this.frameNew();
    if (!s.connection) {
      if (verbose) new obsidian.Notice("Pas de connexion Drive. Ouvrez les réglages du module.");
      return;
    }
    const cfg = this.app.vault.configDir;
    const notes = this.app.vault.getMarkdownFiles().filter((f) => isNote(f, cfg));
    const todo = notes.filter((f) => {
      const done = s.sent[f.path];
      return !done || f.stat.mtime > done.mtime;
    });
    let count = 0;
    let skipped = 0;
    try {
      for (const file of todo) {
        if (await this.sendOne(file)) count++;
        else skipped++;
      }
      this.lastError = "";
      if (count && (s.showNotice || verbose)) new obsidian.Notice(count === 1 ? "Note envoyée dans Évazion." : `${count} notes envoyées dans Évazion.`, 2500);
      else if (verbose && !count) {
        new obsidian.Notice(
          `Rien de nouveau à envoyer. ${notes.length} note(s) vue(s) dans ce coffre` +
          (skipped ? `, dont ${skipped} sans titre ni texte, ignorée(s).` : "."),
          8000
        );
      }
    } catch (e) {
      console.error(LOG, e);
      if (e.message !== this.lastError || verbose) new obsidian.Notice(`Envoi vers Évazion : ${e.message}`, 8000);
      this.lastError = e.message;
      return;
    }
    await this.trimNotes();
  }

  // Ne garde dans le coffre que les dernières notes créées. Une note n'est retirée que si sa dernière version est
  // partie et que Drive confirme l'avoir. Sans réseau ou au moindre doute, elle reste. Une note affichée aussi.
  async trimNotes() {
    const s = this.settings;
    const keep = Number(s.keep);
    if (!(keep > 0) || this.isSourceVault() || !s.connection) return;
    const cfg = this.app.vault.configDir;
    const born = (f) => f.stat.ctime || f.stat.mtime;
    const old = this.app.vault.getMarkdownFiles()
      .filter((f) => isNote(f, cfg))
      .sort((a, b) => born(b) - born(a) || b.stat.mtime - a.stat.mtime)
      .slice(keep);
    if (!old.length) return;
    const shown = new Set();
    this.app.workspace.iterateAllLeaves((leaf) => leaf.view && leaf.view.file && shown.add(leaf.view.file.path));
    let count = 0;
    try {
      for (const file of old) {
        const done = s.sent[file.path];
        const mtime = file.stat.mtime;
        if (shown.has(file.path)) continue;
        if (done) {
          if (mtime > done.mtime || !(await this.drive.has(done.id))) continue;
        } else {
          // Jamais envoyée : seulement une note sans titre et sans texte, où il n'y a rien à perdre.
          const text = await this.app.vault.read(file);
          if (!isUntitled(file) || (text.trim() && !isTemplateOnly(text, s.template))) continue;
        }
        if (this.app.vault.getAbstractFileByPath(file.path) !== file || file.stat.mtime !== mtime) continue;
        await this.app.vault.trash(file, false);
        count++;
      }
    } catch (e) {
      console.warn(LOG, "anciennes notes non retirées", e);
    }
    if (count > 1) new obsidian.Notice(`${count} anciennes notes retirées de ce coffre. Elles restent dans Évazion.`, 6000);
  }

  async sendOne(file) {
    const s = this.settings;
    const mtime = file.stat.mtime;
    const written = await this.app.vault.read(file);
    const text = linkValues(written, (folder, name) => this.linkOf(folder, name), s.values.names);
    // Une note dont seul le titre est rempli part quand même (le titre est le nom du fichier).
    // Seule une note restée « Sans titre », vide ou ne contenant que le modèle, attend d'avoir du contenu.
    if (isUntitled(file) && (!text.trim() || isTemplateOnly(written, s.template))) return false;
    const done = s.sent[file.path];
    if (done && done.id && (await this.drive.update(done.id, text))) {
      s.sent[file.path] = { id: done.id, mtime };
    } else {
      const parentId = await this.drive.inboxId();
      const name = await this.drive.freeName(parentId, file.name);
      const meta = await this.drive.create(parentId, name, text);
      if (!meta || !meta.id) throw new Error("Réponse inattendue de Google Drive.");
      s.sent[file.path] = { id: meta.id, mtime };
    }
    await this.saveSettings();
    return true;
  }

  async onRename(file, oldPath) {
    const s = this.settings;
    if (s.framed[oldPath]) {
      delete s.framed[oldPath];
      s.framed[file.path] = true;
      await this.saveSettings();
    }
    const done = s.sent[oldPath];
    if (!done) {
      // Note pas encore envoyée qu'on vient de titrer : on programme son envoi.
      if (isNote(file, this.app.vault.configDir)) this.schedule();
      return;
    }
    delete s.sent[oldPath];
    if (!(file instanceof obsidian.TFile) || file.extension !== "md") {
      await this.saveSettings();
      return;
    }
    s.sent[file.path] = done;
    await this.saveSettings();
    if (oldPath.split("/").pop() === file.name) return;
    try {
      await this.drive.rename(done.id, file.name);
    } catch (e) {
      console.warn(LOG, "renommage dans Drive impossible", e);
    }
  }

  async onDelete(file) {
    // La note reste dans Drive : on oublie seulement le lien.
    const s = this.settings;
    if (s.sent[file.path] || s.framed[file.path]) {
      delete s.sent[file.path];
      delete s.framed[file.path];
      await this.saveSettings();
    }
  }
}

module.exports = EnvoiEvazionPlugin;
