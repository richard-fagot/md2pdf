/*
 * rfa-pdf-export – Plugin Obsidian
 * Exporte la note active en PDF via Pandoc + Typst.
 *
 * Propriétés frontmatter attendues dans la note :
 *   titre      : Titre principal  (défaut : nom du fichier)
 *   sous_titre : Sous-titre       (défaut : "")
 *   version    : Version          (défaut : "1.0")
 *
 * La date est toujours celle du jour (format JJ/MM/AAAA).
 */

const { Plugin, PluginSettingTab, Setting, Notice, Modal, resolveSubpath } = require("obsidian");
const path  = require("path");
const fs    = require("fs");
const os    = require("os");
const cp    = require("child_process");

// ─── Paramètres par défaut ────────────────────────────────────────────────────
const DEFAULT_SETTINGS = {
  pandocPath : "",          // vide = exécutable embarqué dans le répertoire du plugin
  typstPath  : "",          // vide = exécutable embarqué dans le répertoire du plugin
  templateDir: "",          // vide = sous-dossier « modele/ » du plugin (sinon répertoire de la note)
  outputDir  : "",          // vide = même répertoire que la note
  lastOutputDir: "",        // dernier répertoire choisi dans le sélecteur (mémorisé automatiquement)
  openAfter  : true,
  pdfViewer  : "",          // vide = application par défaut du système
};

// ─── Rétroliens de section (« Référencé par … ») ───────────────────────────────
// Recrée dans le PDF ce que le plugin « Section Backlinks » affiche à l'écran :
// à la fin de chaque section portant une ancre de bloc (## Titre ^id), la liste
// des sections qui la référencent.
//
// Le PDF ne contient qu'UNE note. Les renvois sont donc traités ainsi :
//   • Renvoi depuis la MÊME note   → SAUT INTERNE cliquable vers la section, dans
//                                    le PDF (via une étiquette invisible posée
//                                    sous le titre source).
//   • Renvoi depuis une AUTRE note → la section cible n'est pas dans ce PDF : rien
//                                    à atteindre. Affiché en TEXTE simple (aucun
//                                    lien mort), ou masqué (BACKLINK_INCLUDE_EXTERNAL).
const INJECT_SECTION_BACKLINKS   = true;       // false → désactive complètement.
const BACKLINK_INCLUDE_EXTERNAL  = true;       // false → n'affiche QUE les renvois de la même note.
const BACKLINK_LINK_COLOR        = "#1a5fb4";  // "" → pas de couleur.

// ─── Registre des types de notes ───────────────────────────────────────────────
// Associe la valeur de la propriété frontmatter `type` à :
//   - model : le fichier modèle Typst (que VOUS créez, déposé dans modele/)
//   - fn    : la fonction Typst appelée (définie dans ce modèle)
//   - props : la liste ORDONNÉE des propriétés frontmatter passées en arguments
//             positionnels, dans l'ordre attendu par la fonction Typst.
//   - titleProps (facultatif) : propriétés utilisées pour nommer le PDF de sortie
//             (par défaut : `props`).
//   - rebaseHeadings (facultatif) : true → les titres sont décalés pour que le
//             plus haut niveau présent dans le document devienne « # »
//             (ex. une note qui commence à « ## » : ## → #, ### → ##…).
//
// Le plugin génère alors automatiquement l'appel :
//     #show: doc => fn(prop1, prop2, …, doc)
//
// Ce registre n'est PAS exposé dans les réglages : il est figé dans le plugin.
// Pour ajouter un type, ajoutez une entrée ci-dessous (clé = valeur de `type`,
// en minuscules, espaces remplacés par « _ », sans accents) et créez le
// fichier modèle correspondant dans modele/.
const NOTE_TYPES = {
  // Compte rendu → compte_rendu(projet, titre, sous_titre, version, statut, date, doc)
  // L'ordre de `props` doit correspondre EXACTEMENT à l'ordre des paramètres
  // de la fonction Typst, et chaque nom doit correspondre à une propriété du
  // frontmatter de la note.
  compte_rendu: {
    model     : "compte_rendu.typ",
    fn        : "compte_rendu",
    props     : ["projet", "sujet", "type", "version", "statut", "date_de_la_réunion"],
    titleProps: ["type", "sujet", "version", "statut"],
  },

  // Type par défaut : note sans propriété `type` (ou `type` inconnu).
  // obsidian.typ ne fournit plus de fonction de rendu « clé en main » (c'est
  // désormais une bibliothèque de blocs : setTemplate, project, subtitle…), donc
  // le défaut se rabat sur le modèle « compte_rendu » pour rester fonctionnel.
  // Pour un vrai gabarit par défaut, créez un modele/defaut.typ (sur le modèle
  // de compte_rendu.typ) et faites pointer `_default` dessus.
  _default: {
    model     : "compte_rendu.typ",
    fn        : "compte_rendu",
    props     : ["projet", "titre", "sous_titre", "version", "statut", "date"],
    titleProps: ["titre", "version"],
  },

  specifications_generales: {
    model     : "specifications_generales.typ",
    fn        : "specifications_generales",
    props     : ["projet", "sujet", "titre", "sous_titre", "version", "statut", "date"],
    titleProps: ["titre", "version"],
  },

  // Fragment de spécification : même rendu que les spécifications générales,
  // mais la note est un extrait (souvent rédigé à partir de « ## ») : ses
  // titres sont remontés pour que le premier niveau soit « # ».
  fragment_de_specification: {
    model         : "specifications_generales.typ",
    fn            : "specifications_generales",
    props         : ["projet", "sujet", "titre", "sous_titre", "version", "statut", "date"],
    titleProps    : ["titre", "version"],
    rebaseHeadings: true,
  },
  
  // ───── À COMPLÉTER : ajoutez ici vos autres types de notes ─────
  // Exemple (adaptez fn, props et le nom du fichier modèle à votre convention).
  // Rappel : `props` = paramètres de la fonction Typst, dans le même ordre.
  //
  //
  // specifications_detaillees: {
  //   model     : "specifications_detaillees.typ",
  //   fn        : "specifications_detaillees",
  //   props     : ["projet", "titre", "sous_titre", "version", "statut", "date"],
  //   titleProps: ["titre", "version"],
  // },
};

// ─── Utilitaires ─────────────────────────────────────────────────────────────

/** Retourne la date du jour au format JJ/MM/AAAA */
function todayFR() {
  const d = new Date();
  const dd   = String(d.getDate()).padStart(2, "0");
  const mm   = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

/** Dimensions en pixels d'une image ({ width, height }), lues dans l'en-tête
 *  du fichier (PNG, JPEG, GIF, BMP, WebP). null si format non reconnu (SVG…)
 *  ou fichier illisible : Typst déduit alors la taille du DPI du fichier.
 *  Sert à reproduire l'affichage d'Obsidian, qui ignore le DPI (1 px = 1 px
 *  CSS = 0,75 pt), alors que Typst s'y fie (sans DPI : 1 px = 1 pt). */
function readImagePixelSize(absPath) {
  let b;
  try {
    const fd = fs.openSync(absPath, "r");
    try {
      b = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 256 * 1024));
      fs.readSync(fd, b, 0, b.length, 0);
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
  const ok = (w, h) => (w > 0 && h > 0 ? { width: w, height: h } : null);
  const ascii = (o, n) => b.toString("latin1", o, o + n);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) {          // PNG
    return ok(b.readUInt32BE(16), b.readUInt32BE(20));
  }
  if (b.length >= 10 && ascii(0, 3) === "GIF") {                      // GIF
    return ok(b.readUInt16LE(6), b.readUInt16LE(8));
  }
  if (b.length >= 26 && ascii(0, 2) === "BM") {                       // BMP
    return ok(Math.abs(b.readInt32LE(18)), Math.abs(b.readInt32LE(22)));
  }
  if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const fmt = ascii(12, 4);
    if (fmt === "VP8 ") return ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    if (fmt === "VP8L") {
      const v = b.readUInt32LE(21);
      return ok((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1);
    }
    if (fmt === "VP8X") return ok(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {             // JPEG
    // Parcours des segments jusqu'au SOFn (hors DHT C4, JPG C8, DAC CC).
    // L'orientation EXIF (photo « tournée ») n'est pas prise en compte.
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) return null;
      const m = b[o + 1];
      if (m === 0xff) { o++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return ok(b.readUInt16BE(o + 7), b.readUInt16BE(o + 5));
      }
      o += 2 + b.readUInt16BE(o + 2);
    }
  }
  return null;
}

/** Noms candidats pour un exécutable selon la plateforme.
 *  Sous Windows on essaie .exe / .cmd / .bat puis le nom nu. */
function exeCandidates(base) {
  if (process.platform === "win32") {
    return [`${base}.exe`, `${base}.cmd`, `${base}.bat`, base];
  }
  return [base];
}

/** Recherche récursive (profondeur limitée) d'un exécutable nommé `base`
 *  dans `rootDir`. Permet de trouver pandoc/typst dans un sous-dossier
 *  versionné (p. ex. « typst-3.14.2/ », « pandoc-3.10/ ») sans coder en
 *  dur le nom du dossier. Retourne le chemin absolu ou null. */
function findExecutable(rootDir, base, maxDepth = 4) {
  const wanted = new Set(exeCandidates(base).map(c => c.toLowerCase()));

  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (_) { return null; }

    // 1. Fichiers de ce niveau (priorité au niveau le moins profond)
    for (const e of entries) {
      if (e.isFile() && wanted.has(e.name.toLowerCase())) {
        return path.join(dir, e.name);
      }
    }
    // 2. Sous-répertoires
    if (depth >= maxDepth) return null;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const found = walk(path.join(dir, e.name), depth + 1);
      if (found) return found;
    }
    return null;
  };

  return walk(rootDir, 0);
}

/** Nettoie un titre de section pour l'affichage dans un rétrolien :
 *  retire l'ancre de bloc en fin de titre (« ^id ») et tronque après un
 *  éventuel séparateur « — ». Doit rester identique au plugin Section
 *  Backlinks pour que les chemins de section soient affichés à l'identique. */
function cleanHeadingTitle(raw) {
  let t = String(raw).replace(/\s*\^[A-Za-z0-9_-]+\s*$/, "");
  const dashMatch = /^(.*?)\s+—\s+.*$/.exec(t);
  if (dashMatch) t = dashMatch[1];
  return t.trim();
}

// ─── Lignes vides autour des blocs ───────────────────────────────────────────
// Obsidian reconnaît un titre, une liste, un tableau, un callout… même collé au
// texte voisin ; Pandoc, lui, exige une ligne vide, faute de quoi le bloc est
// fondu dans le paragraphe. ensureBlankLines() ajoute les lignes manquantes
// avant et après : titres, listes, tableaux, callouts et citations, blocs de
// code, images et inclusions seules sur leur ligne, séparateurs (---), notes de
// bas de page ([^1]: …). Elle s'applique aussi à l'intérieur des callouts et
// des éléments de liste.
//
// Ne sont jamais modifiés : les lignes consécutives d'un paragraphe, l'intérieur
// des blocs de code et des formules $$…$$, les éléments successifs d'une liste
// (une ligne vide entre eux l'aérerait). Une liste numérotée collée à un
// paragraphe n'est reconnue que si elle commence par 1 (règle d'Obsidian) :
// une phrase coupée avant « 2024. » n'est pas une liste.
const RE_FENCE    = /^\s*(`{3,}(?!.*`)|~{3,})/;
const RE_ATX      = /^ {0,3}#{1,6}(?:\s|$)/;
const RE_SETEXT   = /^ {0,3}(?:-{3,}|={3,})\s*$/;
const RE_RULE     = /^ {0,3}(?:-{3,}|\*{3,}|_{3,}|-(?:[ \t]+-){2,}|\*(?:[ \t]+\*){2,}|_(?:[ \t]+_){2,})\s*$/;
const RE_QUOTE    = /^ {0,3}>[ \t]?/;
const RE_CALLOUT  = /^\[![^\]]+\]/;
const RE_ITEM     = /^ {0,3}(?:[-*+]|(\d{1,9})[.)])(?:[ \t]+|\s*$)/;
const RE_FOOTNOTE = /^ {0,3}\[\^[^\]\s]+\]:[ \t]*/;
const RE_TABLE_DELIM = /^ {0,3}(?=.*\|)\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const RE_EMBEDS   =
  /^ {0,3}(?:(?:!\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)]*\)(?:\{[^}]*\})?)\s*)+(?:\^[A-Za-z0-9_-]+\s*)?$/;

/** Suit l'ouverture / la fermeture des blocs de code, ligne après ligne.
 *  `fence` = délimiteur du bloc en cours, ou null. */
function nextFence(fence, text) {
  if (!fence) {
    const m = RE_FENCE.exec(text);
    return m ? m[1] : null;
  }
  const t = text.trim();
  const closes = t.length >= fence.length && t === fence[0].repeat(t.length);
  return closes ? null : fence;
}

function ensureBlankLines(markdown) {
  const lines = markdown.split("\n").map((text) => ({ pre: "", text }));
  return spaceBlocks(lines, false).map((l) => l.pre + l.text).join("\n");
}

/** `lines` = [{ pre, text }] : `pre` est le préfixe du conteneur (« > », puce,
 *  retrait), `text` le contenu à analyser. `inItem` : élément de liste. */
function spaceBlocks(lines, inItem) {
  const isBlank = (i) => i >= lines.length || !lines[i].text.trim();
  const isTable = (i) =>
    i + 1 < lines.length && lines[i].text.includes("|") &&
    !/^(?: {4}|\t)/.test(lines[i].text) && RE_TABLE_DELIM.test(lines[i + 1].text);

  // Type du bloc commençant à la ligne i ; null = texte de paragraphe.
  const blockAt = (i, afterText) => {
    const t = lines[i].text;
    if (/^(?: {4}|\t)/.test(t)) return null;      // code indenté ou suite de texte
    if (RE_FENCE.test(t))    return "fence";
    if (RE_ATX.test(t))      return "heading";
    if (RE_RULE.test(t))     return "rule";
    if (RE_QUOTE.test(t))    return "quote";
    if (RE_FOOTNOTE.test(t)) return "footnote";
    const item = RE_ITEM.exec(t);
    if (item) {
      const interrupts = t.slice(item[0].length).trim() && (!item[1] || Number(item[1]) === 1);
      if (!afterText || interrupts) return "list";
    }
    if (isTable(i))          return "table";
    if (RE_EMBEDS.test(t))   return "embed";
    return null;
  };

  // Sépare un préfixe de `n` caractères du contenu de la ligne.
  const shift = (l, n) => ({ pre: l.pre + l.text.slice(0, n), text: l.text.slice(n) });
  // Nombre de caractères de retrait couvrant au plus `width` colonnes.
  const indentLength = (t, width) => {
    let n = 0, col = 0;
    while (col < width && (t[n] === " " || t[n] === "\t")) {
      col += t[n] === "\t" ? 4 - (col % 4) : 1;
      n++;
    }
    return n;
  };

  // Lit un élément de liste / une note de bas de page : sa première ligne, puis
  // les lignes en retrait. Renvoie l'index suivant.
  const readItem = (i, markerLength, width, out) => {
    const body = [shift(lines[i], markerLength)];
    let fence = nextFence(null, body[0].text.replace(/^(?:\s*(?:[-*+]|\d{1,9}[.)])[ \t]+)+/, ""));
    let j = i + 1;
    for (; j < lines.length; j++) {
      const t = lines[j].text;
      if (!fence) {
        if (isBlank(j)) {
          // Lignes vides : dans l'élément seulement si la suite est en retrait.
          let k = j;
          while (k < lines.length && isBlank(k)) k++;
          if (k >= lines.length || !/^(?: {2}|\t)/.test(lines[k].text)) break;
        } else if (!/^[ \t]/.test(t)) break;
        else if (RE_ITEM.test(t) && /^ */.exec(t)[0].length < Math.min(width, 2)) break;
      }
      fence = nextFence(fence, t);
      body.push(shift(lines[j], indentLength(t, width)));
    }
    out.push(...spaceBlocks(body, true));
    return j;
  };

  const out = [];
  let prev = null;                                 // bloc précédent, si adjacent
  let i = 0;
  while (i < lines.length) {
    if (isBlank(i)) { out.push(lines[i++]); prev = null; continue; }

    let kind = blockAt(i, prev === "text") || "text";
    // Titre souligné (=== ou ---) : la ligne de texte et son soulignement.
    if (kind === "text" && i + 1 < lines.length && RE_SETEXT.test(lines[i + 1].text)) {
      kind = "setext";
    }

    const together =
      prev === null ||
      (prev === kind && (kind === "text" || kind === "list" || kind === "footnote")) ||
      (inItem && prev === "text" && kind === "list");   // sous-liste
    if (!together) out.push({ pre: lines[i].pre.trimEnd(), text: "" });
    prev = kind;

    if (kind === "fence") {
      let fence = null;
      do {
        fence = nextFence(fence, lines[i].text);
        out.push(lines[i++]);
      } while (fence && i < lines.length);
    } else if (kind === "quote") {
      const body = [];
      let fence = null;
      for (; i < lines.length; i++) {
        const m = RE_QUOTE.exec(lines[i].text);
        if (!m) break;
        const l = shift(lines[i], m[0].length);
        // « > [!type] » collé au callout précédent : c'est un nouveau callout.
        if (!fence && body.length && RE_CALLOUT.test(l.text)) break;
        fence = nextFence(fence, l.text);
        body.push(l);
      }
      out.push(...spaceBlocks(body, false));
    } else if (kind === "list") {
      const marker = RE_ITEM.exec(lines[i].text)[0];
      i = readItem(i, marker.length, marker.trimEnd().length + 1, out);
    } else if (kind === "footnote") {
      i = readItem(i, RE_FOOTNOTE.exec(lines[i].text)[0].length, 4, out);
    } else if (kind === "table") {
      const piped = /^\s*\|/.test(lines[i].text);
      out.push(lines[i++], lines[i++]);
      while (!isBlank(i) && (piped ? /^\s*\|/.test(lines[i].text)
                                   : lines[i].text.includes("|") && !blockAt(i, true))) {
        out.push(lines[i++]);
      }
    } else if (kind === "setext") {
      out.push(lines[i++], lines[i++]);
    } else if (kind === "text" && /^\s*\$\$/.test(lines[i].text)) {
      // Formule : jusqu'au $$ fermant (à défaut, jusqu'à la ligne vide).
      let open = !lines[i].text.trim().slice(2).includes("$$");
      out.push(lines[i++]);
      while (open && !isBlank(i)) {
        open = !lines[i].text.includes("$$");
        out.push(lines[i++]);
      }
    } else {
      out.push(lines[i++]);                        // texte, titre, séparateur, image
    }
  }
  return out;
}

// ─── Plugin principal ─────────────────────────────────────────────────────────
class PandocTypstExportPlugin extends Plugin {

  async onload() {
    await this.loadSettings();

    // Commande via palette
    this.addCommand({
      id   : "export-pdf-pandoc-typst",
      name : "Générer le PDF",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file && file.extension === "md") {
          if (!checking) this.exportCurrentFile();
          return true;
        }
        return false;
      },
    });

    // Entrée dans le menu contextuel (clic droit sur un fichier .md)
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file && file.extension === "md") {
          menu.addItem((item) => {
            item
              .setTitle("Générer le PDF")
              .setIcon("file-down")
              .onClick(() => this.exportFile(file));
          });
        }
      })
    );

    // Onglet de paramètres
    this.addSettingTab(new PandocTypstSettingTab(this.app, this));
  }

  // ── Export du fichier actif ──────────────────────────────────────────────
  async exportCurrentFile() {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("Aucun fichier actif.");
      return;
    }
    await this.exportFile(file);
  }

  // ── Dialogue « Enregistrer sous » ───────────────────────────────────────
  // Renvoie le chemin choisi, ou null si l'utilisateur annule.
  async askOutputFile(defaultPath) {
    const electron = require("electron");
    let dialog = electron.remote && electron.remote.dialog;
    if (!dialog) {
      try { dialog = require("@electron/remote").dialog; } catch (e) { /* indisponible */ }
    }
    if (!dialog) {
      new Notice("Sélecteur de fichier indisponible : PDF enregistré à l'emplacement par défaut.");
      return defaultPath;
    }
    const res = await dialog.showSaveDialog({
      title      : "Générer le PDF",
      defaultPath,
      filters    : [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (res.canceled || !res.filePath) return null;
    // Mémoriser le répertoire choisi pour la prochaine génération.
    const chosenDir = path.dirname(res.filePath);
    if (chosenDir !== this.settings.lastOutputDir) {
      this.settings.lastOutputDir = chosenDir;
      await this.saveSettings();
    }
    return /\.pdf$/i.test(res.filePath) ? res.filePath : res.filePath + ".pdf";
  }

  // ── Cœur de l'export ────────────────────────────────────────────────────
  async exportFile(file) {
    // ── 1. Lire le contenu brut de la note ──────────────────────────────
    const rawContent = await this.app.vault.read(file);

    // ── 2. Extraire le frontmatter ───────────────────────────────────────
    // On utilise d'abord le parseur YAML natif d'Obsidian (metadataCache),
    // qui gère correctement guillemets, accents, types, listes, etc.
    // Repli sur le parseur maison si le cache n'est pas (encore) disponible.
    const cache = this.app.metadataCache.getFileCache(file);
    const rawFront = (cache && cache.frontmatter)
      ? cache.frontmatter
      : this.parseFrontmatter(rawContent);

    // Normaliser les CLÉS du frontmatter : minuscules + espaces remplacés
    // par « _ » (même traitement que pour la valeur de `type`). Ainsi une
    // propriété notée « Sous titre », « Projet » ou « SOUS TITRE » dans la
    // note correspond aux clés attendues (sous_titre, projet, …).
    const normKey = (k) => String(k).trim().toLowerCase().replace(/\s+/g, "_");
    const meta = {};
    for (const [k, v] of Object.entries(rawFront)) {
      meta[normKey(k)] = v;
    }

    // Chemin absolu de la note
    const vaultPath  = this.app.vault.adapter.basePath;
    const notePath   = path.join(vaultPath, file.path);
    const noteDir    = path.dirname(notePath);
    const baseName   = file.basename;   // sans extension

    // ── 3. Dictionnaire de valeurs (frontmatter + valeurs calculées) ─────
    const vars = Object.assign({}, meta);
    vars.titre = meta.titre || baseName;        // défaut = nom du fichier
    if (!vars.date)    vars.date    = todayFR(); // défaut = date du jour
    if (!vars.version) vars.version = "1.0";     // défaut historique

    // ── 3a. Déterminer le type de note et le modèle Typst associé ────────
    // Normalisation : minuscules, espaces remplacés par « _ », accents retirés
    // (ainsi « Compte rendu » correspond à la clé « compte_rendu », et
    // « Fragment de spécification » à « fragment_de_specification »).
    const typeKey = String(meta.type || "").trim().toLowerCase().replace(/\s+/g, "_")
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const spec    = NOTE_TYPES[typeKey] || NOTE_TYPES._default;

    // ── 3a'. Choix du fichier de sortie par l'utilisateur ────────────────
    // Nom proposé construit à partir des propriétés du type ; le dialogue
    // s'ouvre dans le dernier répertoire choisi s'il existe encore, sinon dans
    // celui défini dans les paramètres (à défaut, celui de la note).
    // Fait tôt car le répertoire choisi sert aussi de point de
    // référence pour les liens RELATIFS vers les annexes (cf. §5c).
    const sanitize = (s) => String(s).replace(/[\\/:*?"<>|]/g, "_").trim();
    const titleProps = spec.titleProps || spec.props;
    const outputName =
      titleProps.map(p => vars[p]).filter(Boolean).map(sanitize).join(" - ")
      || sanitize(baseName);
    const lastDir    = this.settings.lastOutputDir;
    const defaultDir = (lastDir && fs.existsSync(lastDir))
      ? lastDir
      : (this.settings.outputDir || noteDir);
    const outputFile = await this.askOutputFile(path.join(defaultDir, `${outputName}.pdf`));
    if (!outputFile) return;   // annulé par l'utilisateur
    const outputDir = path.dirname(outputFile);

    // ── 3b. Corps du document : frontmatter retiré, inclusions dépliées ──
    // Pandoc injecte automatiquement title/subtitle/date dans $body$ quand
    // il trouve des métadonnées YAML, ce qui double la page de titre et le
    // sommaire générés par obsidian.typ. On passe donc à Pandoc un fichier
    // dont le frontmatter est entièrement supprimé.
    // Les notes incluses (![[note]], ![[note#Titre]], ![[note#^bloc]]) sont
    // remplacées par leur contenu : la suite du traitement voit un document
    // unique, comme si tout avait été rédigé dans la note maître.
    const composed = await this.composeDocument(file, rawContent);
    // Notes dont du contenu figure dans le PDF (maître + notes incluses).
    const docPaths = composed.paths;

    // ── 3c. Largeur des colonnes des tableaux ───────────────────────────
    // Le calcul est désormais fait par obs-table() dans obsidian.typ, à partir
    // des métriques RÉELLES de la fonte (measure() côté Typst). L'ancien hack
    // qui réécrivait la ligne de tirets « |---|---| » pour piloter les largeurs
    // émises par Pandoc est donc supprimé : ces largeurs sont ignorées, seul
    // leur NOMBRE (= nombre de colonnes) est utilisé.
    //
    // Injection des rétroliens de section (« Référencé par … »). Non bloquant :
    // en cas d'échec, on exporte sans les rétroliens plutôt que de faire échouer
    // toute la conversion.
    let bodyNorm = composed.lines.map((l) => l.text).join("\n");
    try {
      bodyNorm = this.injectSectionBacklinks(composed.lines, file);
    } catch (e) {
      console.error("[rfa-pdf-export] Injection des rétroliens impossible :", e);
    }

    // Lignes vides oubliées autour des titres, listes, tableaux, images…
    // APRÈS les rétroliens, qui s'appuient sur les numéros de ligne d'origine ;
    // AVANT les figures, qui doivent être seules dans leur paragraphe.
    bodyNorm = ensureBlankLines(bodyNorm);

    // ── 4. Répertoire du template ────────────────────────────────────────
    // Réglage explicite > sous-dossier « modele/ » embarqué > répertoire de la note.
    const pluginDir = this.getPluginDir();
    const embeddedModele = path.join(pluginDir, "modele");
    let templateDir;
    if (this.settings.templateDir) {
      templateDir = this.settings.templateDir;
    } else if (fs.existsSync(embeddedModele)) {
      templateDir = embeddedModele;
    } else {
      templateDir = noteDir;
    }

    // Le fichier modèle dépend du type de note (cf. registre NOTE_TYPES).
    const modelFile = path.join(templateDir, spec.model);
    if (!fs.existsSync(modelFile)) {
      new Notice(
        `Modèle Typst introuvable : ${spec.model}\n` +
        `(type de note : « ${typeKey || "défaut"} »)\n` +
        `attendu dans : ${templateDir}`,
        9000
      );
      return;
    }

    // ── 5. Générer le template.typ qui appelle la fonction du modèle ─────
    // Forme générée :
    //   #import "obsidian.typ": callout      (si présent — pour les callouts du corps)
    //   #import "<model>": <fn>
    //   #show: doc => <fn>(prop1, prop2, …, doc)
    //   $body$
    const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    // Une propriété vide d'Obsidian vaut `null` (pas `undefined`) : on traite
    // null comme undefined → chaîne vide, pour ne pas écrire « null » dans le PDF.
    const argValues = spec.props.map(p => {
      const v = vars[p];
      return `"${esc(v === undefined || v === null ? "" : v)}"`;
    });
    const argList   = [...argValues, "doc"].join(", ");
	console.log(argList);
    // callout() et horizontalrule sont définis dans obsidian.typ et utilisés
    // par le corps : callout() via callouts.lua, et #horizontalrule émis par
    // Pandoc pour chaque séparateur « --- ».
    // obsidian.typ fournit callout(), horizontalrule et obs-table(). S'il est
    // absent, on n'importe rien — et la substitution des tableaux du § 10 est
    // désactivée, faute de quoi le document appellerait une fonction inconnue.
    const hasObsidianLib = fs.existsSync(path.join(templateDir, "obsidian.typ"));
    const calloutImport = hasObsidianLib
      ? `#import "obsidian.typ": callout, horizontalrule, obs-table\n`
      : "";

    // obs-image : TOUTE image de la note passe par cette fonction (cf. § 10-bis).
    // Taille affichée = la plus petite des contraintes suivantes (ratio
    // toujours conservé, jamais d'agrandissement) :
    //   • taille naturelle « Obsidian » : 1 px = 0,75 pt, comme à l'écran
    //     (px = dimensions en pixels lues dans le fichier ; à défaut, taille
    //     déduite par Typst du DPI du fichier) ;
    //   • w / h : taille indiquée dans la note (![[img.png|300]] ou
    //     |300x200), en px convertis en pt — c'est un MAXIMUM ;
    //   • largeur disponible (colonne, cellule…) ;
    //   • hauteur de la zone de texte de la page, moins une réserve pour la
    //     légende d'une figure (OBS_IMAGE_CAPTION_RESERVE).
    // Défini ici (et non dans obsidian.typ) pour ne pas dépendre du modèle,
    // et parce que les chemins d'image sont résolus par rapport au fichier
    // qui appelle image() : document.typ, à la racine de tmpDir.
    // ATTENTION : template Pandoc → aucun « $ » dans ce code.
    const OBS_IMAGE_CAPTION_RESERVE = "4em";
    const obsImageDef =
      `#let obs-image(path, px: none, w: none, h: none, alt: none) = layout(size => {\n` +
      `  let nat = if px != none { (width: px.at(0) * 0.75pt, height: px.at(1) * 0.75pt) }\n` +
      `            else { measure(image(path)) }\n` +
      `  let ratios = (1.0, size.width / nat.width)\n` +
      `  if w != none { ratios.push(w / nat.width) }\n` +
      `  if h != none { ratios.push(h / nat.height) }\n` +
      `  if size.height < float.inf * 1pt {\n` +
      `    let max-h = (size.height - ${OBS_IMAGE_CAPTION_RESERVE}).to-absolute()\n` +
      `    if max-h > 0pt { ratios.push(max-h / nat.height) }\n` +
      `  }\n` +
      `  image(path, width: nat.width * calc.min(..ratios), alt: alt)\n` +
      `})\n`;

    const templateContent =
      calloutImport +
      obsImageDef +
      `#import "${spec.model}": ${spec.fn}\n` +
      `#show: doc => ${spec.fn}(${argList})\n` +
      `$body$\n`;

    // ── 6. Écrire le template temporaire dans un répertoire temp ─────────
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-typst-"));

    // Copier tous les fichiers .typ du templateDir dans tmpDir
    // (obsidian.typ, template.typ, et tout autre fichier requis)
    try {
      const typFiles = fs.readdirSync(templateDir).filter(f => f.endsWith(".typ"));
      for (const f of typFiles) {
        fs.copyFileSync(path.join(templateDir, f), path.join(tmpDir, f));
      }
      // Copier les ressources (logo, etc.) vers tmpDir/assets.
      // Les modèles Typst référencent image("assets/logo.webp") : les fichiers
      // doivent donc atterrir dans tmpDir/assets. On accepte plusieurs sources,
      // ce qui permet un dossier d'assets PARTAGÉ à la racine du plugin :
      //   - <pluginDir>/asset  ou  <pluginDir>/assets   (partagé, racine du plugin)
      //   - <templateDir>/assets                         (spécifique ; surcharge)
      // Quel que soit le nom de la source, le contenu est copié dans .../assets.
      const assetsDest = path.join(tmpDir, "assets");
      const assetSources = [
        path.join(pluginDir, "asset"),
        path.join(pluginDir, "assets"),
        path.join(templateDir, "assets"),
      ];
      const copyDirInto = (src, dest) => {
        fs.mkdirSync(dest, { recursive: true });
        for (const e of fs.readdirSync(src, { withFileTypes: true })) {
          const s = path.join(src, e.name);
          const d = path.join(dest, e.name);
          if (e.isDirectory()) copyDirInto(s, d);
          else fs.copyFileSync(s, d);
        }
      };
      for (const src of assetSources) {
        if (fs.existsSync(src)) copyDirInto(src, assetsDest);
      }
    } catch (e) {
      new Notice(`Erreur lors de la copie des ressources Typst :\n${e.message}`);
      this.cleanTmp(tmpDir);
      return;
    }

    // Écraser template.typ avec notre version patchée
    const tmpTemplate = path.join(tmpDir, "template.typ");
    try {
      fs.writeFileSync(tmpTemplate, templateContent, "utf8");
    } catch (e) {
      new Notice(`Impossible d'écrire le template temporaire :\n${e.message}`);
      this.cleanTmp(tmpDir);
      return;
    }

    // ── 6-bis. Mise en scène des images dans le dossier temporaire ───────
    // Typst n'accepte PAS de chemin absolu du système de fichiers : toute
    // chaîne passée à image() est résolue par rapport à la RACINE du projet
    // (ici tmpDir, le cwd de Pandoc). Un chemin « C:/RFA/... » est donc
    // interprété comme « <tmpDir>/RFA/... » → « file not found ».
    // Solution : copier chaque image effectivement utilisée dans
    // <tmpDir>/images/ et n'émettre qu'un chemin RELATIF. Le nom de
    // destination est neutralisé (ni espace ni accent) et préfixé d'un
    // compteur, ce qui garantit l'unicité entre dossiers homonymes.
    const imagesDir = path.join(tmpDir, "images");
    const stagedImages = new Map();   // source absolue (clé normalisée) → chemin relatif
    const stageImage = (absPath) => {
      const key = path.resolve(absPath).toLowerCase();
      if (stagedImages.has(key)) return stagedImages.get(key);
      try {
        fs.mkdirSync(imagesDir, { recursive: true });
        const ext  = path.extname(absPath).toLowerCase();
        const base = path.basename(absPath, path.extname(absPath))
          .replace(/[^A-Za-z0-9_-]+/g, "_")
          .slice(0, 40);
        const name = `img${stagedImages.size}_${base}${ext}`;
        fs.copyFileSync(absPath, path.join(imagesDir, name));
        const rel = `images/${name}`;
        stagedImages.set(key, rel);
        return rel;
      } catch (e) {
        console.error("[rfa-pdf-export] Copie d'image impossible :", absPath, e);
        return null;
      }
    };
	
    // ── 5a-bis. Références de bloc Obsidian (ancres + renvois cliquables) ─
    // Convention utilisée dans les notes (syntaxe Obsidian native) :
    //   • Une ANCRE de bloc s'écrit  ^identifiant  — soit SEULE sur sa ligne,
    //     soit à la FIN d'une ligne (précédée d'une espace). Elle ne doit PAS
    //     apparaître dans le PDF. (La forme *^identifiant* est aussi acceptée.)
    //   • Un RENVOI vers cette ancre s'écrit comme un wikilink pointant sur le
    //     bloc :  [[#^identifiant|texte]]  ou  [[note#^identifiant|texte]].
    //
    // Traitement :
    //   • l'ancre devient un `metadata` Typst ÉTIQUETÉ, invisible et neutre en
    //     mise en page :  #metadata(none)<obsref-identifiant> ;
    //   • le renvoi devient un vrai lien cliquable  #link(<obsref-identifiant>)…,
    //     coloré pour être identifiable.
    //
    // Garde-fou : Typst échoue à la compilation si l'on pointe vers un label
    // inexistant. On ne génère donc un lien QUE si l'ancre correspondante est
    // définie dans CETTE note. Un renvoi vers l'ancre d'une AUTRE note (absente
    // du PDF mono-fichier) retombe sur l'ancien comportement (texte en italique).

    // Nom de label Typst dérivé d'un identifiant de bloc (préfixe = espace de
    // noms pour éviter toute collision avec les labels générés par Pandoc).
    const refSlug = (s) =>
      "obsref-" + String(s).toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "");
    // Échappement pour une chaîne littérale Typst ("…").
    const typstStr = (s) =>
      '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    // Couleur des renvois internes (modifiable). "" pour ne pas colorer.
    const REF_LINK_COLOR = "#1a5fb4";
    // Couleur des liens vers une annexe (fichier du vault livré à côté du PDF).
    // "" pour ne pas colorer.
    const ANNEXE_LINK_COLOR = "#1a5fb4";

    // Encode un chemin RELATIF (déjà normalisé en « / ») en URI : les espaces
    // et les caractères non-ASCII sont percent-encodés (%20, %C3%A9…), les « / »
    // sont conservés. C'est la forme conforme aux URI, décodée par les lecteurs
    // PDF courants (Acrobat, SumatraPDF, Edge…). Si votre lecteur n'ouvre pas
    // les chemins encodés, remplacez `encodeURI(p)` par `p` (chemin brut).
    const encodeRelPath = (p) => encodeURI(p);

    // Résout une cible de wikilink (le linkpath, SANS le sous-chemin #…) en
    // TFile du vault, exactement comme le fait Obsidian (résolution par nom /
    // chemin le plus court). Retourne le TFile ou null.
    const resolveVaultFile = (linkpath) =>
      linkpath ? this.app.metadataCache.getFirstLinkpathDest(linkpath, file.path) : null;

    // Table des titres de section portant une ancre de bloc DANS LE DOCUMENT
    // (note maître et notes incluses) :
    //   anchorId → titre nettoyé de ses décorateurs (« … — [XXXX] », « ^id »),
    // via cleanHeadingTitle() (même normalisation que les rétroliens).
    // Sert à nommer un renvoi [[#^id]] SANS alias par le NOM de la section
    // référencée plutôt que par l'identifiant brut de l'ancre. Les
    // identifiants sont supposés uniques dans le document (à la charge du
    // rédacteur) : en cas de doublon, la première occurrence l'emporte.
    const anchorHeadingTitles = new Map();
    try {
      for (const p of docPaths) {
        const f = this.app.vault.getAbstractFileByPath(p);
        if (!f) continue;
        for (const h of this.getAnchoredHeadings(f)) {
          if (!anchorHeadingTitles.has(h.anchorId)) {
            anchorHeadingTitles.set(h.anchorId, cleanHeadingTitle(h.heading));
          }
        }
      }
    } catch (e) {
      console.error("[rfa-pdf-export] Titres d'ancres de section indisponibles :", e);
    }

    // ── Redimensionnement des images (syntaxe Obsidian) ───────────────────
    //   ![[img.png|300]]              largeur max 300 px
    //   ![[img.png|300x200]]          boîte max 300 × 200 px (ratio conservé)
    //   ![[img.png|Légende|300]]      légende/alt + taille (ordre indifférent)
    // Le premier segment qui ressemble à une taille est la taille ; les autres
    // forment le texte alternatif / la légende. Dans un tableau, Obsidian
    // échappe le séparateur (« \| ») : on le normalise d'abord.
    const RE_IMG_SIZE = /^(\d+)(?:\s*x\s*(\d+))?$/i;
    const parseImageEmbed = (rawName) => {
      const parts = String(rawName).replace(/\\\|/g, "|").split("|").map(s => s.trim());
      const filename = parts.shift();
      let w = null, h = null;
      const altParts = [];
      for (const p of parts) {
        const sm = w === null && h === null ? p.match(RE_IMG_SIZE) : null;
        if (sm) { w = Number(sm[1]); h = sm[2] ? Number(sm[2]) : null; }
        else altParts.push(p);
      }
      return { filename, alt: altParts.join("|"), w, h };
    };
    // px CSS (unité d'Obsidian) → pt Typst : 1 px = 0,75 pt (96 dpi).
    const pxToPt = (px) => `${+(px * 0.75).toFixed(2)}pt`;
    // Dimensionnement des images : Pandoc ne sait que FORCER une taille (et
    // en pouces), pas la plafonner. On émet donc une image Markdown ORDINAIRE
    // — Pandoc garde la main sur la figure, la légende (mise en forme
    // Markdown comprise) et le label — mais vers un chemin MARQUEUR unique
    // (« obs-sized-N/images/… »). Après Pandoc, le § 10-bis remplace
    //   image("marqueur"  par  obs-image("chemin", px: …, w: …, h: …
    // (défini dans le template généré, cf. § 5). Toutes les images sont
    // concernées, avec ou sans taille, pour qu'aucune ne déborde de la page.
    const sizedImages = new Map();   // marqueur → appel obs-image( sans « ) »
    const sizedImagePath = (absPath, rel, w, h) => {
      const px = readImagePixelSize(absPath);
      const marker = `obs-sized-${sizedImages.size}/${rel}`;
      sizedImages.set(marker,
        `obs-image(${typstStr(rel)}` +
        (px ? `, px: (${px.width}, ${px.height})` : "") +
        (w !== null ? `, w: ${pxToPt(w)}` : "") +
        (h !== null ? `, h: ${pxToPt(h)}` : ""));
      return marker;
    };

    // Motifs d'ancre reconnus :
    //   1. ^id  seul sur sa ligne, ou en fin de ligne précédé d'une espace.
    //      Le caret DOIT être en début de ligne ou précédé d'une espace : cela
    //      évite les faux positifs de type exposant (« x^2 » n'est pas capté).
    //   2. *^id*  (forme italique explicite, tolérée).
    const RE_ANCHOR_NATIVE = /(^[ \t]*|[ \t]+)\^([A-Za-z0-9_-]+)[ \t]*$/gm;
    const RE_ANCHOR_ITALIC = /\*\^([A-Za-z0-9_-]+)\*/g;

    // ── 5a-ter. Images avec ancre de bloc → figures Typst étiquetées ─────
    // Convention dans la note (syntaxe Obsidian native) :
    //   ![[schema.png|Légende de la figure]] ^fig-archi
    // devient, pour Pandoc :
    //   ![Légende de la figure](chemin/absolu/schema.png){#fig-archi}
    // Pandoc émet alors  #figure(image(…), caption: […]) <fig-archi>, que
    // Typst NUMÉROTE automatiquement (« Fig. 1 – Légende… »). Un renvoi
    // [[#^fig-archi]] dans le texte devient @fig-archi (→ « Fig. 1 »,
    // cliquable) — voir le gestionnaire de wikilinks plus bas.
    //
    // Contraintes :
    //   • l'image doit être SEULE sur sa ligne (avec l'ancre en fin de
    //     ligne), entourée de lignes vides : Pandoc ne crée une figure
    //     implicite que pour une image seule dans son paragraphe ;
    //   • identifiants sans « : » (fig-archi, pas fig:archi) : Obsidian
    //     ne l'accepte pas dans les ancres de bloc.
    // Cette passe DOIT précéder le recensement des ancres obsref ci-dessous,
    // sinon l'ancre serait aussi convertie en #metadata (doublon inutile).
    const figureLabels = new Set();
    const RE_IMG_FIG = /^([ \t]*)!\[\[([^\]]+)\]\][ \t]+\^([A-Za-z0-9_-]+)[ \t]*$/gm;
    const bodyFig = bodyNorm.replace(RE_IMG_FIG, (m, lead, rawName, id) => {
      const { filename, alt, w, h } = parseImageEmbed(rawName);
      const found = this.findImageInVault(vaultPath, filename);
      if (!found) {
        new Notice(`Image introuvable dans le vault : ${filename}`, 6000);
        return `${lead}*(image introuvable : ${filename})*`;
      }
      // La copie doit précéder l'enregistrement du label : si elle échoue,
      // aucune figure n'est émise et un renvoi @id ferait échouer Typst.
      const rel = stageImage(found);
      if (!rel) {
        new Notice(`Image illisible : ${filename}`, 6000);
        return `${lead}*(image illisible : ${filename})*`;
      }
      figureLabels.add(id);
      // Pandoc n'émet un #figure <label> QUE si la légende est non vide :
      // repli sur le nom de fichier si l'utilisateur n'en a pas fourni.
      let caption = alt;
      if (!caption) {
        caption = filename.replace(/\.[^.]+$/, "");
        new Notice(
          `Figure ^${id} : légende manquante, repli sur « ${caption} ».`,
          6000
        );
      }
      // Lignes vides autour : Pandoc exige que l'image soit SEULE dans son
      // paragraphe pour la promouvoir en figure (sinon le label n'existe pas
      // et tout renvoi @${id} ferait échouer la compilation Typst).
      // Dimensionnement : cf. sizedImagePath().
      return `\n${lead}![${caption}](${sizedImagePath(found, rel, w, h)}){#${id}}\n`;
    });

    // Recenser les ancres réellement définies dans la note (les deux formes),
    // afin de ne créer un lien que vers une cible présente dans le document.
    const definedRefs = new Set();
    for (const m of bodyFig.matchAll(RE_ANCHOR_NATIVE)) definedRefs.add(refSlug(m[2]));
    for (const m of bodyFig.matchAll(RE_ANCHOR_ITALIC)) definedRefs.add(refSlug(m[1]));

    // Labels déjà émis (Typst refuse les labels dupliqués : si la même ancre
    // apparaît deux fois, seule la première porte le label).
    const emittedRefs = new Set();
    // Émet une ancre invisible (metadata étiqueté) pour l'identifiant donné.
    const emitAnchor = (id) => {
      const slug = refSlug(id);
      if (emittedRefs.has(slug)) {
        // Ancre en double : pas de second label identique (Typst refuse),
        // mais on reste invisible.
        return "`#metadata(none)`{=typst}";
      }
      emittedRefs.add(slug);
      return `\`#metadata(none)<${slug}>\`{=typst}`;
    };

    // ── 5b. Résoudre les images wiki-link ![[...]] ───────────────────────
    // Obsidian utilise ![[image.png]] ; Pandoc ne comprend que ![](chemin).
    // On cherche chaque image dans le vault et on substitue le chemin absolu.
    const bodyResolved = bodyFig
      .replace(
        /!\[\[([^\]]+)\]\]/g,
        (match, rawName) => {
          const { filename, alt, w, h } = parseImageEmbed(rawName);
          const found = this.findImageInVault(vaultPath, filename);
          if (found) {
            const rel = stageImage(found);
            if (rel) {
              // Dimensionnement : cf. sizedImagePath(). Une image seule
              // dans son paragraphe avec un alt devient une figure légendée
              // (implicit_figures de Pandoc).
              return `![${alt}](${sizedImagePath(found, rel, w, h)})`;
            }
            new Notice(`Image illisible : ${filename}`, 6000);
            return `*(image illisible : ${filename})*`;
          }
          new Notice(`Image introuvable dans le vault : ${filename}`, 6000);
          return `*(image introuvable : ${filename})*`;
        }
      )
      // ── 5b-bis. Ancres de bloc  → metadata Typst étiqueté (invisible) ────
      // Émis en Typst brut (`…`{=typst}) : Pandoc le transmet tel quel au
      // moteur Typst. `metadata(none)` ne produit aucun contenu ni espacement.
      // Deux formes reconnues : ^id (native, ligne seule ou fin de ligne) et
      // *^id* (italique explicite). La forme native préserve l'espace/indentation
      // capturée avant le caret pour ne pas coller au texte précédent.
      .replace(RE_ANCHOR_NATIVE, (match, lead, id) => lead + emitAnchor(id))
      .replace(RE_ANCHOR_ITALIC, (match, id) => emitAnchor(id))
      // ── 5c. Résoudre les liens internes [[…]] ────────────────────────────
      // Les images ![[...]] ayant déjà été traitées ci-dessus, il ne reste que
      // les vrais liens wiki.
      //   • Renvoi vers une ancre de bloc de CETTE note  → lien cliquable.
      //   • Tout autre wikilink                          → texte d'affichage
      //     en italique (comportement historique).
      //   [[note|alias]]        → *alias*
      //   [[note]]              → *note*
      //   [[note#titre]]        → *note*            (ancre retirée, faute d'alias)
      //   [[note#titre|alias]]  → *alias*
      //   [[#^id|texte]]        → #link(<obsref-id>)[texte]   (si ancre définie)
      //   [[note#^id|texte]]    → #link(<obsref-id>)[texte]   (si ancre définie)
      .replace(
        /\[\[([^\]\n]+)\]\]/g,
        (match, rawInner) => {
          // Dans une cellule de tableau Markdown, Obsidian ÉCHAPPE le séparateur
          // du wikilink : [[cible\|alias]]. Sans cette normalisation, `targetPart`
          // se termine par « \ », le motif d'ancre #^id ne correspond plus et le
          // renvoi retombe en simple texte italique (le lien est perdu).
          const inner = rawInner.replace(/\\\|/g, "|");
          const pipe = inner.indexOf("|");
          const targetPart = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
          const aliasPart  = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";

          // Renvoi vers une ancre de bloc : la cible se termine par #^identifiant
          const blockMatch = targetPart.match(/#\^([A-Za-z0-9_-]+)$/);
          if (blockMatch) {
            const hash     = targetPart.indexOf("#");
            const linkpath = (hash > 0 ? targetPart.slice(0, hash) : "").trim();
            // Le renvoi vise-t-il une note présente dans le PDF ? [[#^id]]
            // (note courante, maître ou incluse) ou [[note#^id]] vers la note
            // maître ou une note incluse. Sinon la cible est hors du PDF : pas
            // de lien, même si un identifiant identique existe ici.
            const targetsDoc =
              !linkpath || docPaths.has(resolveVaultFile(linkpath)?.path);
            // Renvoi vers une FIGURE étiquetée (cf. passe 5a-ter) :
            //   • sans alias → @fig-id : Typst génère « Fig. N » (numéro
            //     automatique, lien cliquable, localisé par le modèle) ;
            //   • avec alias → lien cliquable au texte choisi.
            if (targetsDoc && figureLabels.has(blockMatch[1])) {
              if (!aliasPart) return `\`@${blockMatch[1]}\`{=typst}`;
              const figLink = `#link(<${blockMatch[1]}>, ${typstStr(aliasPart)})`;
              const figExpr = REF_LINK_COLOR
                ? `#text(fill: rgb(${typstStr(REF_LINK_COLOR)}))[${figLink}]`
                : figLink;
              return `\`${figExpr}\`{=typst}`;
            }
            const slug = refSlug(blockMatch[1]);
            // Texte affiché : alias explicite, sinon — si l'ancre est posée sur
            // un TITRE du document — le NOM de la section (décorateurs retirés),
            // sinon nom de note, sinon id brut.
            let display = aliasPart;
            if (!display) {
              const headingTitle = targetsDoc
                ? anchorHeadingTitles.get(blockMatch[1])
                : null;
              display = headingTitle || linkpath || blockMatch[1];
            }
            // Lien cliquable seulement si l'ancre existe dans ce document.
            if (targetsDoc && definedRefs.has(slug)) {
              const linkExpr = `#link(<${slug}>, ${typstStr(display)})`;
              const expr = REF_LINK_COLOR
                ? `#text(fill: rgb(${typstStr(REF_LINK_COLOR)}))[${linkExpr}]`
                : linkExpr;
              return `\`${expr}\`{=typst}`;
            }
            // Ancre absente (renvoi vers une autre note) : repli en italique.
            return display ? `*${display}*` : match;
          }

          // ── Renvoi vers une ANNEXE (fichier du vault, extension ≠ .md) ───
          // [[annexe.bpmn]] · [[dossier/annexe.bpmn|alias]] · [[annexe.pdf]] …
          // Si la cible se résout, dans le vault, vers un fichier qui n'est PAS
          // une note (.md), on émet un LIEN CLIQUABLE dont la destination est le
          // chemin RELATIF de l'annexe depuis le répertoire du PDF. Livrés
          // ensemble en conservant l'arborescence, un clic ouvre le fichier avec
          // l'application associée — ou, à défaut, l'explorateur dans son dossier.
          {
            const subHash  = targetPart.indexOf("#");
            const linkpath = (subHash >= 0 ? targetPart.slice(0, subHash) : targetPart).trim();
            const dest     = resolveVaultFile(linkpath);
            if (dest && String(dest.extension).toLowerCase() !== "md") {
              const annexeAbs = path.join(vaultPath, dest.path);
              // Chemin relatif PDF → annexe, en séparateurs « / » (URI).
              const rel  = path.relative(outputDir, annexeAbs).split(path.sep).join("/");
              const uri  = encodeRelPath(rel);
              const text = aliasPart || linkpath || dest.name;
              const linkExpr = `#link(${typstStr(uri)}, ${typstStr(text)})`;
              const expr = ANNEXE_LINK_COLOR
                ? `#text(fill: rgb(${typstStr(ANNEXE_LINK_COLOR)}))[${linkExpr}]`
                : linkExpr;
              return `\`${expr}\`{=typst}`;
            }
          }

          // Wikilink ordinaire → texte d'affichage en italique.
          let display;
          if (pipe >= 0) {
            display = inner.slice(pipe + 1).trim();
          } else {
            const target = inner.trim();
            const hash = target.indexOf("#");
            display = (hash >= 0 ? target.slice(0, hash) : target).trim();
            // Lien interne pur vers une ancre ([[#titre]]) : garder le titre
            if (display === "" && hash >= 0) {
              display = target.slice(hash + 1).replace(/^\^/, "").trim();
            }
          }
          if (display === "") return match; // structure inattendue : on n'altère pas
          return `*${display}*`;
        }
      );
    // Écrire le fichier .md temporaire SANS frontmatter
    // (pour éviter que Pandoc injecte un bloc titre dans $body$)
    const tmpMd = path.join(tmpDir, `${baseName}.md`);
    try {
      fs.writeFileSync(tmpMd, bodyResolved, "utf8");
    } catch (e) {
      new Notice(`Impossible d'écrire le fichier source temporaire :\n${e.message}`);
      this.cleanTmp(tmpDir);
      return;
    }

    // ── 7. Fichier de sortie : choisi par l'utilisateur, cf. §3a'. ───────

    // ── 8. Construire la commande Pandoc ─────────────────────────────────
    // Filtres Lua : callouts.lua (callouts Obsidian) + checkbox-preserve.lua (cases à cocher)
    // Recherchés dans le templateDir puis dans le sous-dossier « script/ » embarqué.
    const luaFilters = ["callouts.lua", "checkbox-preserve.lua"];
    const luaSearchDirs = [templateDir, path.join(pluginDir, "script")];
    const luaArgs = luaFilters
      .map(f => {
        for (const d of luaSearchDirs) {
          const p = path.join(d, f);
          if (fs.existsSync(p)) return p;
        }
        return null;
      })
      .filter(Boolean)
      .map(p => `--lua-filter=${p}`);

    // Fichier Typst intermédiaire. La chaîne est en DEUX temps
    //   (pandoc -t typst → document.typ → typst compile → PDF)
    // au lieu de « --pdf-engine=typst », afin de pouvoir post-traiter le Typst
    // généré (cf. § 10 : surcharge des tableaux par obs-table). Effet de bord
    // appréciable : le .typ reste dans tmpDir et devient un artefact de débogage.
    const tmpTyp = path.join(tmpDir, "document.typ");

    // Réindexation des titres (types à `rebaseHeadings`) : Pandoc décale tous
    // les titres (--shift-heading-level-by) pour que le plus haut niveau
    // présent dans le document (inclusions comprises) devienne « # ». Le
    // niveau est relevé sur les titres ATX hors blocs de code ; Pandoc, lui,
    // n'applique le décalage qu'aux vrais titres.
    const headingShiftArgs = [];
    if (spec.rebaseHeadings) {
      let minLevel = 7, fence = null;
      for (const line of bodyResolved.split("\n")) {
        const fm = /^\s*(`{3,}|~{3,})/.exec(line);
        if (fence) {
          if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length) fence = null;
          continue;
        }
        if (fm) { fence = fm[1]; continue; }
        const h = /^ {0,3}(#{1,6})(?:[ \t]|$)/.exec(line);
        if (h) minLevel = Math.min(minLevel, h[1].length);
      }
      if (minLevel > 1 && minLevel < 7) {
        headingShiftArgs.push(`--shift-heading-level-by=-${minLevel - 1}`);
      }
    }

    const pandocArgs = [
      tmpMd,                   // fichier source SANS frontmatter
      "--wrap=none",
	   // markdown-citations : @ref non traité comme citation.
	   // -yaml_metadata_block : les « --- » du corps (séparateurs) ne sont pas
	   //   interprétés comme des blocs de métadonnées YAML (le frontmatter est
	   //   de toute façon déjà retiré en amont).
	   // -auto_identifiers : Pandoc n'ajoute plus de label Typst automatique
	   //   après chaque titre (= Titre … <slug>). Ces labels entraient en
	   //   collision avec les ancres de bloc *^id* placées en fin de titre
	   //   (Typst « perdait » alors notre label). Aucune fonctionnalité du
	   //   plugin ne dépend de ces identifiants de titre.
	   "--from", "markdown-citations-yaml_metadata_block-auto_identifiers",
      "-t", "typst",
      ...headingShiftArgs,
      `--template=${tmpTemplate}`,
      ...luaArgs,
      "-o", tmpTyp,
    ];

    // Arguments de la seconde étape (compilation Typst → PDF).
    const typstArgs = ["compile", "--root", tmpDir, tmpTyp, outputFile];

    new Notice(`Génération du PDF en cours…`);

    // ── 9. Lancer Pandoc ─────────────────────────────────────────────────
    // Exécutables résolus : réglage explicite, sinon binaire embarqué du plugin.
    const pandocExe = this.resolveBinary("pandoc", this.settings.pandocPath);
    const typstExe  = this.resolveBinary("typst",  this.settings.typstPath);

    // PATH enrichi avec les répertoires de pandoc ET typst.
    // (Pandoc invoque typst via --pdf-engine=typst : son dossier doit être sur le PATH.)
    const extraPaths = this.buildExtraPath(pandocExe, typstExe);

    // ── 9b. Journaliser la commande exacte (debug) ───────────────────────
    // Visible dans la console développeur (Ctrl+Maj+I → onglet Console).
    // Permet de rejouer la conversion dans un terminal et de voir les logs
    // complets de Pandoc/Typst.
    const binDirs = [pandocExe, typstExe]
      .filter(e => e && (e.includes("/") || e.includes("\\")))
      .map(e => path.dirname(e));
    const q = (s) => `"${s}"`;
    const replayBlock =
      `cd /d ${q(tmpDir)}\r\n` +
      (binDirs.length ? `set "PATH=${binDirs.join(";")};%PATH%"\r\n` : "") +
      [q(pandocExe), ...pandocArgs.map(q)].join(" ") + "\r\n" +
      [q(typstExe), ...typstArgs.map(q)].join(" ");
    console.log("[rfa-pdf-export] Dossier de travail :", tmpDir);
    console.log("[rfa-pdf-export] Commande (à coller dans un terminal) :\n" + replayBlock);

    cp.execFile(
      pandocExe,
      pandocArgs,
      {
        cwd: tmpDir,
        env: { ...process.env, PATH: extraPaths },
        timeout: 60000,
      },
      (err, stdout, stderr) => {
        if (err) {
          console.error("[rfa-pdf-export] STDERR:", stderr);
          console.error("[rfa-pdf-export] ERROR:", err.message);
          console.error("[rfa-pdf-export] Fichiers conservés pour debug :", tmpDir);
          // On NE nettoie PAS le dossier temporaire en cas d'erreur :
          // il contient le template, le .md source et les modèles .typ, ce qui
          // permet de rejouer la commande ci-dessus dans un terminal.
          new Notice(
            `Erreur de conversion. Détails dans la console (Ctrl+Maj+I).\n` +
            `Fichiers de debug conservés dans :\n${tmpDir}`,
            15000
          );
          return;
        }

        // ── 10. Surcharger les tableaux par obs-table() ─────────────────
        // Pandoc écrit des largeurs de colonnes explicites, dérivées du seul
        // signal dont il dispose (le nombre de tirets), donc aveugles aux
        // métriques de la fonte. On remplace le constructeur `#table(` par
        // `#obs-table(` (défini dans obsidian.typ), qui recalcule les largeurs
        // en mesurant réellement le texte.
        //   • `#table(`        → constructeur : c'est la seule occurrence
        //                        préfixée de « # » dans la sortie de Pandoc ;
        //   • `table.header(`, `table.hline()` s'écrivent SANS « # » et ne sont
        //     donc jamais touchés par la substitution.
        // ── 10-bis. Images → obs-image() ────────────────────────────────
        // Chaque  image("obs-sized-N/…"  (chemin marqueur, cf. sizedImagePath)
        // devient  obs-image("…", px: …, w: …, h: …  ; les arguments éventuellement
        // ajoutés par Pandoc (alt…) et la parenthèse fermante sont conservés.
        try {
          if (hasObsidianLib || sizedImages.size) {
            let typSrc = fs.readFileSync(tmpTyp, "utf8");
            if (hasObsidianLib) typSrc = typSrc.replace(/#table\(/g, "#obs-table(");
            for (const [marker, call] of sizedImages) {
              typSrc = typSrc.split(`image(${typstStr(marker)}`).join(call);
            }
            fs.writeFileSync(tmpTyp, typSrc, "utf8");
          }
        } catch (e) {
          console.error("[rfa-pdf-export] Post-traitement du Typst impossible :", e);
          // Non bloquant : on compile le Typst tel que Pandoc l'a produit.
        }

        // ── 11. Compiler le Typst en PDF ────────────────────────────────
        cp.execFile(
          typstExe,
          typstArgs,
          {
            cwd: tmpDir,
            env: { ...process.env, PATH: extraPaths },
            timeout: 60000,
          },
          (err2, stdout2, stderr2) => {
            if (err2) {
              console.error("[rfa-pdf-export] TYPST STDERR:", stderr2);
              console.error("[rfa-pdf-export] TYPST ERROR:", err2.message);
              console.error("[rfa-pdf-export] Fichiers conservés pour debug :", tmpDir);
              // Comme pour Pandoc : on conserve le dossier temporaire, qui
              // contient maintenant AUSSI le document.typ fautif.
              new Notice(
                `Erreur de compilation Typst. Détails dans la console (Ctrl+Maj+I).\n` +
                `Fichiers de debug conservés dans :\n${tmpDir}`,
                15000
              );
              return;
            }

            // Succès : on peut nettoyer.
            this.cleanTmp(tmpDir);
            new Notice(`PDF généré :\n${outputFile}`);

            if (this.settings.openAfter) {
              this.openPdf(outputFile);
            }
          }
        );
      }
    );
  }

  // ── Rétroliens de section : index vault-wide ────────────────────────────
  // Reproduit la logique du plugin « Section Backlinks ».
  //   Clé   : "cheminNote.md#^idAncre"
  //   Valeur: [{ sourcePath, sectionPath, sectionLine, linkLine }, …]
  // sectionPath = fil d'Ariane des titres menant au renvoi ; sectionLine = ligne
  // du titre immédiat contenant le renvoi ; linkLine = ligne du renvoi lui-même
  // (coordonnées du fichier SOURCE).
  buildSectionReferenceIndex() {
    const referencesByKey = new Map();
    const files = this.app.vault.getMarkdownFiles();
    for (const f of files) {
      const cache = this.app.metadataCache.getFileCache(f);
      if (!cache || !cache.links) continue;
      const headings = (cache.headings ?? [])
        .slice()
        .sort((a, b) => a.position.start.line - b.position.start.line);
      for (const link of cache.links) {
        const raw = link.link;
        const hashIdx = raw.indexOf("#");
        if (hashIdx === -1) continue;
        const sub = raw.substring(hashIdx + 1);
        if (!sub.startsWith("^")) continue;                 // seulement #^bloc
        const anchorId = sub.substring(1);
        const linkpath = raw.substring(0, hashIdx);
        const targetFile = linkpath
          ? this.app.metadataCache.getFirstLinkpathDest(linkpath, f.path)
          : f;                                              // [[#^id]] = cette note
        if (!targetFile) continue;

        const linkLine = link.position.start.line;
        let immediateIdx = -1;
        for (let i = 0; i < headings.length; i++) {
          if (headings[i].position.start.line <= linkLine) immediateIdx = i;
          else break;
        }

        let sectionPath = f.basename;
        let sectionLine = 0;
        if (immediateIdx !== -1) {
          const chain = [{
            title: cleanHeadingTitle(headings[immediateIdx].heading),
            line: headings[immediateIdx].position.start.line,
          }];
          let currentLevel = headings[immediateIdx].level;
          for (let i = immediateIdx - 1; i >= 0; i--) {
            if (headings[i].level < currentLevel) {
              chain.unshift({
                title: cleanHeadingTitle(headings[i].heading),
                line: headings[i].position.start.line,
              });
              currentLevel = headings[i].level;
              if (currentLevel === 1) break;
            }
          }
          sectionPath = chain.map((c) => c.title).join(" > ");
          sectionLine = chain[chain.length - 1].line;
        }

        const key = `${targetFile.path}#^${anchorId}`;
        const list = referencesByKey.get(key) ?? [];
        list.push({ sourcePath: f.path, sectionPath, sectionLine, linkLine });
        referencesByKey.set(key, list);
      }
    }
    return referencesByKey;
  }

  // Titres d'un fichier portant une ancre de bloc sur leur propre ligne
  // (## Titre ^id). Retourne [{ anchorId, heading, level, line }, …].
  getAnchoredHeadings(file) {
    const cache = this.app.metadataCache.getFileCache(file);
    if (!cache || !cache.headings || !cache.blocks) return [];
    const anchors = [];
    for (const h of cache.headings) {
      const line = h.position.start.line;
      for (const [id, block] of Object.entries(cache.blocks)) {
        if (block.position.start.line === line) {
          anchors.push({ anchorId: id, heading: h.heading, level: h.level, line });
        }
      }
    }
    return anchors;
  }

  // ── Inclusions de notes (transclusion) ─────────────────────────────────
  // Construit le corps du document : la note maître, frontmatter retiré, où
  // chaque inclusion d'une note Markdown est remplacée par son contenu :
  //   ![[note]]          → toute la note (sans son frontmatter) ;
  //   ![[note#Titre]]    → la section (jusqu'au prochain titre de niveau
  //                        égal ou supérieur), découpée par resolveSubpath()
  //                        comme le fait Obsidian ;
  //   ![[note#^id]]      → le bloc ; si l'ancre est posée sur un titre, toute
  //                        la section de ce titre.
  // Les inclusions sont dépliées récursivement. Les niveaux de titre de la
  // note incluse sont CONSERVÉS tels quels (choix éditorial : le rédacteur
  // reste maître de la structure). Les inclusions d'autres fichiers (images,
  // PDF…) sont laissées telles quelles aux passes suivantes.
  //
  // Retourne { lines, paths } :
  //   lines : [{ text, path, line }] — chaque ligne avec sa PROVENANCE (note
  //           et numéro de ligne dans cette note, coordonnées du cache
  //           Obsidian) ; path = line = null pour les lignes ajoutées ;
  //   paths : Set des notes dont du contenu figure dans le document.
  async composeDocument(file, rawContent) {
    const MAX_DEPTH = 10;
    const RE_FM = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
    const fmLineCount = (content) => {
      const m = content.match(RE_FM);
      return m ? (m[0].match(/\n/g) || []).length : 0;
    };
    const lines = [];
    const paths = new Set();
    const pushGen = (text) => lines.push({ text, path: null, line: null });
    const fail = (msg, raw) => {
      new Notice(`${msg} : ${raw}`, 6000);
      pushGen(`*(${msg.toLowerCase()} : ${raw.replace(/^!/, "")})*`);
    };

    // Inclut la note `dest` (sous-chemin `sub` éventuel : « #Titre », « #^id »).
    const include = async (dest, sub, stack, raw) => {
      const key = dest.path + sub;
      if (stack.includes(key)) return fail("Inclusion circulaire ignorée", raw);
      if (stack.length > MAX_DEPTH) return fail("Inclusions trop imbriquées", raw);
      const content = await this.app.vault.cachedRead(dest);
      let from = fmLineCount(content), to = Infinity;
      if (sub) {
        const cache = this.app.metadataCache.getFileCache(dest);
        const r = cache ? resolveSubpath(cache, sub) : null;
        if (!r) return fail("Section introuvable", raw);
        from = r.start.line;
        if (r.type === "heading") {
          to = r.end ? r.end.line : Infinity;
        } else {
          to = r.end.line + 1;
          // Ancre posée sur un titre → la section entière.
          const hs = cache.headings ?? [];
          const h = hs.find((x) => x.position.start.line === from);
          if (h) {
            const next = hs.find((x) => x.position.start.line > from && x.level <= h.level);
            to = next ? next.position.start.line : Infinity;
          }
        }
      }
      await expand(dest, content, from, to, [...stack, key]);
    };

    // Recopie les lignes [from, to) de la note `f`, en dépliant ses inclusions.
    const expand = async (f, content, from, to, stack) => {
      paths.add(f.path);
      const src = content.split("\n");
      to = Math.min(to, src.length);
      let fence = null;                                    // bloc de code en cours
      for (let i = from; i < to; i++) {
        const text = src[i];
        const push = (t) => lines.push({ text: t, path: f.path, line: i });
        const fm = /^\s*(`{3,}|~{3,})/.exec(text);
        if (fence) {
          if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length) fence = null;
          push(text);
          continue;
        }
        if (fm) { fence = fm[1]; push(text); continue; }

        let last = 0;
        for (const m of text.matchAll(/!\[\[([^\]]+)\]\]/g)) {
          const target = m[1].replace(/\\\|/g, "|").split("|")[0].trim();
          const hash = target.indexOf("#");
          const linkpath = hash >= 0 ? target.slice(0, hash) : target;
          const sub = hash >= 0 ? target.slice(hash) : "";
          const ext = path.extname(linkpath).toLowerCase();
          const dest = linkpath
            ? this.app.metadataCache.getFirstLinkpathDest(linkpath, f.path)
            : f;                                           // ![[#Titre]] : cette note
          const isNote = dest ? dest.extension === "md" : (ext === "" || ext === ".md");
          if (!isNote) continue;                           // image, PDF… : passes suivantes
          // L'inclusion forme un bloc à part : texte qui la précède et qui la
          // suit sur la même ligne conservé, séparé par des lignes vides.
          const before = text.slice(last, m.index);
          if (before.trim()) push(before);
          pushGen("");
          if (dest) await include(dest, sub, stack, m[0]);
          else fail("Note introuvable", m[0]);
          pushGen("");
          last = m.index + m[0].length;
        }
        if (last === 0) push(text);
        else if (text.slice(last).trim()) push(text.slice(last));
      }
    };

    await expand(file, rawContent, fmLineCount(rawContent), Infinity, [file.path]);
    return { lines, paths };
  }

  // ── Injection des blocs de rétroliens dans le corps du document ──────────
  // `doc` = lignes du document composé (cf. composeDocument), avec leur
  // provenance. Renvoie le texte du document enrichi de blocs Typst bruts
  // (```{=typst}…```). Le document est traité comme s'il avait été rédigé
  // d'un seul tenant dans la note maître :
  //   • toute section ancrée (## Titre ^id) du document — note maître ou note
  //     incluse — reçoit en fin de section la liste des sections qui la
  //     référencent ;
  //   • un renvoi situé DANS le document (maître ou inclusion) est un saut
  //     interne cliquable vers la section du PDF qui le contient, nommée par
  //     son fil d'Ariane dans le PDF ;
  //   • un renvoi depuis une note ABSENTE du PDF est affiché en texte.
  // Cette passe DOIT précéder les passes figures/ancres/wikilinks (qui
  // décalent les lignes) — d'où l'appel au §3c.
  injectSectionBacklinks(doc, file) {
    const text = doc.map((l) => l.text);
    if (!INJECT_SECTION_BACKLINKS) return text.join("\n");

    const masterName = file.basename;
    const posKey = (p, l) => `${p}\u0000${l}`;
    const docIndex = new Map();                            // provenance → index (1re occurrence)
    doc.forEach((l, i) => {
      if (l.path !== null && !docIndex.has(posKey(l.path, l.line))) {
        docIndex.set(posKey(l.path, l.line), i);
      }
    });
    const findIdx = (p, l) => docIndex.get(posKey(p, l));

    // Titres et sections ancrées du document, en coordonnées du document.
    const headings = [];                                   // [{ idx, level, title }]
    const anchored = [];                                   // [{ idx, key }]
    for (const p of new Set(doc.map((l) => l.path).filter((p) => p !== null))) {
      const f = this.app.vault.getAbstractFileByPath(p);
      const cache = f && this.app.metadataCache.getFileCache(f);
      if (!cache) continue;
      for (const h of cache.headings ?? []) {
        const idx = findIdx(p, h.position.start.line);
        if (idx !== undefined) {
          headings.push({ idx, level: h.level, title: cleanHeadingTitle(h.heading) });
        }
      }
      for (const a of this.getAnchoredHeadings(f)) {
        const idx = findIdx(p, a.line);
        if (idx !== undefined) anchored.push({ idx, key: `${p}#^${a.anchorId}` });
      }
    }
    if (!anchored.length) return text.join("\n");         // rien à annoter
    headings.sort((a, b) => a.idx - b.idx);

    const index = this.buildSectionReferenceIndex();

    // Section du PDF contenant la ligne `idx` : titre immédiat (ou null) et
    // fil d'Ariane des titres du DOCUMENT qui y mènent.
    const sectionAt = (idx) => {
      let k = -1;
      for (let i = 0; i < headings.length && headings[i].idx <= idx; i++) k = i;
      if (k === -1) return { idx: null, path: masterName };
      const chain = [headings[k].title];
      let level = headings[k].level;
      for (let i = k - 1; i >= 0 && level > 1; i--) {
        if (headings[i].level < level) { chain.unshift(headings[i].title); level = headings[i].level; }
      }
      return { idx: headings[k].idx, path: chain.join(" > ") };
    };

    // Helpers Typst locaux (cette passe s'exécute avant ceux de exportFile).
    const typstStr = (s) =>
      '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

    const inserts = new Map();                             // idx → { before:[], after:[] }
    const addInsert = (idx, t, where) => {
      idx = Math.max(0, Math.min(idx, text.length));
      const cur = inserts.get(idx) || { before: [], after: [] };
      cur[where].push(t);
      inserts.set(idx, cur);
    };

    // Labels de section émis à la demande, dédupliqués. Section sans titre
    // (renvoi placé avant le premier titre) → début du document.
    const labeled = new Set();
    const ensureLabel = (secIdx) => {
      const slug = secIdx === null ? "sec-top" : `sec-${secIdx}`;
      if (labeled.has(slug)) return slug;
      labeled.add(slug);
      const raw = "```{=typst}\n#metadata(none)<" + slug + ">\n```";
      if (secIdx === null) addInsert(0, raw, "before");
      else addInsert(secIdx + 1, raw, "before");         // juste sous le titre cible
      return slug;
    };

    for (const a of anchored) {
      const refs = index.get(a.key);
      if (!refs || !refs.length) continue;

      // Renvois DANS le document → une entrée par section du PDF ; renvois
      // d'une note absente du PDF → une entrée par (note, section) source.
      const internal = new Map();                          // slug → { order, path }
      const external = new Map();                          // clé → ref
      for (const r of refs) {
        const linkIdx = findIdx(r.sourcePath, r.linkLine);
        if (linkIdx !== undefined) {
          const sec = sectionAt(linkIdx);
          const slug = ensureLabel(sec.idx);
          if (!internal.has(slug)) internal.set(slug, { order: sec.idx ?? -1, path: sec.path });
        } else if (BACKLINK_INCLUDE_EXTERNAL) {
          const k = `${r.sourcePath}::${r.sectionLine}`;
          if (!external.has(k)) external.set(k, r);
        }
      }

      const items = [];
      for (const [slug, e] of [...internal].sort((x, y) => x[1].order - y[1].order)) {
        const linkExpr = `#link(<${slug}>, ${typstStr(e.path)})`;
        const colored = BACKLINK_LINK_COLOR
          ? `#text(fill: rgb(${typstStr(BACKLINK_LINK_COLOR)}))[${linkExpr}]`
          : linkExpr;
        items.push(`[${colored} #text(fill: luma(55%))[— #emph(${typstStr(masterName)})]]`);
      }
      const ext = [...external.values()].sort((x, y) =>
        x.sourcePath.localeCompare(y.sourcePath) || x.sectionLine - y.sectionLine);
      for (const r of ext) {
        // Autre note → texte simple (aucun lien : la cible n'est pas ici).
        const noteName = r.sourcePath.split("/").pop().replace(/\.md$/i, "");
        items.push(`[#text(${typstStr(r.sectionPath || noteName)}) ` +
          `#text(fill: luma(55%))[— #emph(${typstStr(noteName)})]]`);
      }
      if (!items.length) continue;

      const label =
        items.length > 1
          ? `↩ Référencé par ${items.length} sections`
          : "↩ Référencé par 1 section";

      const block =
        "```{=typst}\n" +
        "#block(above: 1.2em, below: 0.6em, width: 100%, inset: (left: 8pt), " +
        "stroke: (left: 2pt + luma(75%)))[\n" +
        "  #set text(size: 8.5pt, fill: luma(45%))\n" +
        "  #set par(first-line-indent: 0pt, justify: false)\n" +
        "  #emph[" + label + "]\n" +
        "  #list(indent: 0.4em, spacing: 0.4em, " + items.join(", ") + ")\n" +
        "]\n" +
        "```";

      // À la fin de la section : juste avant le prochain titre du DOCUMENT
      // (tous niveaux), ou en fin de document — comme à l'écran.
      const next = headings.find((h) => h.idx > a.idx);
      addInsert(next ? next.idx : text.length, block, "before");
    }

    if (!inserts.size) return text.join("\n");

    const out = [];
    for (let i = 0; i <= text.length; i++) {
      const ins = inserts.get(i);
      if (ins) for (const t of ins.before) out.push("", t, "");
      if (i < text.length) out.push(text[i]);
    }
    return out.join("\n");
  }

  // ── Ouverture du PDF ────────────────────────────────────────────────────
  openPdf(pdfPath) {
    const viewer = (this.settings.pdfViewer || "").trim().replace(/^"(.*)"$/, "$1");

    if (!viewer) {
      this.openWithDefaultApp(pdfPath);
      return;
    }

    if (!fs.existsSync(viewer)) {
      console.error(`[md2pdf] Lecteur PDF introuvable : ${viewer}`);
      new Notice(
        `Lecteur PDF introuvable :\n${viewer}\nOuverture avec l'application par défaut.`,
        8000
      );
      this.openWithDefaultApp(pdfPath);
      return;
    }

    try {
      // macOS : un bundle .app doit être lancé via `open -a`
      const isMacBundle = process.platform === "darwin" && viewer.endsWith(".app");
      const cmd  = isMacBundle ? "open" : viewer;
      const args = isMacBundle ? ["-a", viewer, pdfPath] : [pdfPath];

      const child = cp.spawn(cmd, args, { detached: true, stdio: "ignore" });
      child.on("error", (err) => {
        console.error(`[md2pdf] Échec du lancement de ${viewer} :`, err);
        new Notice(
          `Impossible de lancer :\n${viewer}\nOuverture avec l'application par défaut.`,
          8000
        );
        this.openWithDefaultApp(pdfPath);
      });
      child.unref();
    } catch (err) {
      console.error(`[md2pdf] Échec du lancement de ${viewer} :`, err);
      new Notice(
        `Impossible de lancer :\n${viewer}\nOuverture avec l'application par défaut.`,
        8000
      );
      this.openWithDefaultApp(pdfPath);
    }
  }

  openWithDefaultApp(pdfPath) {
    if (process.platform === "win32") {
      cp.exec(`start "" "${pdfPath}"`);
    } else {
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      cp.execFile(opener, [pdfPath]);
    }
  }

  // ── Extraction du frontmatter YAML ──────────────────────────────────────
  parseFrontmatter(content) {
    const result = {};
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return result;

    const yaml = match[1];
    for (const line of yaml.split(/\r?\n/)) {
      const m = line.match(/^([^:]+):\s*(.*)$/);
      if (m) {
        const key = m[1].trim();
        let   val = m[2].trim();
        // Retirer les guillemets entourants éventuels
        if ((val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        result[key] = val;
      }
    }
    return result;
  }

  // ── Répertoire absolu du plugin ─────────────────────────────────────────
  // C'est là que se trouvent les exécutables embarqués (pandoc/typst),
  // ainsi que les sous-dossiers modele/ et script/.
  getPluginDir() {
    const vaultPath = this.app.vault.adapter.basePath;
    // manifest.dir = chemin relatif du plugin dans le vault
    // (p. ex. « .obsidian/plugins/rfa-pdf-export »)
    if (this.manifest && this.manifest.dir) {
      return path.join(vaultPath, this.manifest.dir);
    }
    // Repli : reconstruire à partir du dossier de config et de l'id
    const configDir = this.app.vault.configDir || ".obsidian";
    return path.join(vaultPath, configDir, "plugins", this.manifest.id);
  }

  // ── Résolution d'un exécutable (pandoc / typst) ─────────────────────────
  // Priorité :
  //   1. chemin explicite saisi dans les réglages (contient un séparateur) ;
  //   2. exécutable embarqué détecté dans le répertoire du plugin ;
  //   3. repli : le nom nu (laisse le PATH système résoudre).
  resolveBinary(base, userSetting) {
    const setting = (userSetting || "").trim();

    // 1. Surcharge utilisateur explicite
    if (setting && (setting.includes("/") || setting.includes("\\"))) {
      return setting;
    }

    // 2. Exécutable embarqué dans le répertoire du plugin
    const found = findExecutable(this.getPluginDir(), base);
    if (found) return found;

    // 3. Repli
    return setting || base;
  }

  // ── Construction d'un PATH enrichi ──────────────────────────────────────
  // On ajoute au PATH les répertoires des exécutables résolus. Indispensable
  // pour que Pandoc (--pdf-engine=typst) retrouve l'exécutable Typst embarqué.
  buildExtraPath(...exePaths) {
    const parts = [process.env.PATH || ""];

    for (const exe of exePaths) {
      if (exe && (exe.includes("/") || exe.includes("\\"))) {
        parts.push(path.dirname(exe));
      }
    }

    const sep = process.platform === "win32" ? ";" : ":";
    return parts.join(sep);
  }

 // ── Recherche d'une image dans le vault ─────────────────────────────────
  // Parcourt récursivement le vault pour trouver un fichier par son nom.
  // Retourne le chemin absolu ou null si introuvable.
  findImageInVault(vaultPath, filename) {
    const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".tiff"]);
    const ext = path.extname(filename).toLowerCase();

    // Si l'extension n'est pas une image connue, on tente quand même
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (_) { return null; }

      for (const entry of entries) {
        // Ignorer .obsidian et node_modules
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const found = walk(fullPath);
          if (found) return found;
        } else if (entry.name === filename) {
          return fullPath;
        }
      }
      return null;
    };

    return walk(vaultPath);
  }
  // ── Nettoyage du répertoire temporaire ──────────────────────────────────
  cleanTmp(dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }

  // ── Persistance des paramètres ───────────────────────────────────────────
  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

// ─── Onglet Paramètres ────────────────────────────────────────────────────────
class PandocTypstSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("pandoc-typst-modal");

    containerEl.createEl("h2", { text: "Pandoc Typst Export – Paramètres" });

    // ── Chemin Pandoc ──────────────────────────────────────────────────────
    new Setting(containerEl)
      .setName("Chemin de Pandoc (facultatif)")
      .setDesc("Laissez vide pour utiliser l'exécutable Pandoc embarqué dans le répertoire du plugin. Indiquez un chemin complet uniquement pour forcer un autre exécutable.")
      .addText(text =>
        text
          .setPlaceholder("(embarqué)  ou  C:\\RFA\\Apps\\pandoc-3.8.2.1\\pandoc.exe")
          .setValue(this.plugin.settings.pandocPath)
          .onChange(async (v) => {
            this.plugin.settings.pandocPath = v.trim();
            await this.plugin.saveSettings();
          })
      );

    // ── Chemin Typst ───────────────────────────────────────────────────────
    new Setting(containerEl)
      .setName("Chemin de Typst (facultatif)")
      .setDesc("Laissez vide pour utiliser l'exécutable Typst embarqué dans le répertoire du plugin. Indiquez un chemin complet uniquement pour forcer un autre exécutable.")
      .addText(text =>
        text
          .setPlaceholder("(embarqué)  ou  C:\\RFA\\Apps\\typst-0.14.0\\typst.exe")
          .setValue(this.plugin.settings.typstPath)
          .onChange(async (v) => {
            this.plugin.settings.typstPath = v.trim();
            await this.plugin.saveSettings();
          })
      );

    // ── Répertoire du template ─────────────────────────────────────────────
    new Setting(containerEl)
      .setName("Répertoire du template Typst (facultatif)")
      .setDesc(
        "Répertoire contenant template.typ, obsidian.typ et les ressources. " +
        "Laissez vide pour utiliser le dossier « modele/ » embarqué dans le plugin."
      )
      .addText(text =>
        text
          .setPlaceholder("C:\\Users\\moi\\Documents\\typst-templates")
          .setValue(this.plugin.settings.templateDir)
          .onChange(async (v) => {
            this.plugin.settings.templateDir = v.trim();
            await this.plugin.saveSettings();
          })
      );

    // ── Répertoire de sortie ───────────────────────────────────────────────
    new Setting(containerEl)
      .setName("Répertoire de sortie")
      .setDesc("Répertoire dans lequel s'ouvre le sélecteur de fichier à la première génération ; ensuite, le dernier répertoire choisi est proposé. Modifier ce champ réinitialise ce dernier choix. Laissez vide pour utiliser le répertoire de la note.")
      .addText(text =>
        text
          .setPlaceholder("C:\\Users\\moi\\Documents\\pdf")
          .setValue(this.plugin.settings.outputDir)
          .onChange(async (v) => {
            this.plugin.settings.outputDir = v.trim();
            this.plugin.settings.lastOutputDir = "";
            await this.plugin.saveSettings();
          })
      );

    // ── Ouvrir après génération ────────────────────────────────────────────
    new Setting(containerEl)
      .setName("Ouvrir le PDF après génération")
      .setDesc("Ouvre automatiquement le PDF avec l'application par défaut.")
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.openAfter)
          .onChange(async (v) => {
            this.plugin.settings.openAfter = v;
            await this.plugin.saveSettings();
          })
      );

    // ── Application de lecture ─────────────────────────────────────────────
    new Setting(containerEl)
      .setName("Application d'ouverture du PDF")
      .setDesc(
        "Chemin complet de l'exécutable utilisé pour ouvrir le PDF. " +
        "Laissez vide pour utiliser l'application par défaut du système."
      )
      .addText(text =>
        text
          .setPlaceholder("C:\\Program Files\\SumatraPDF\\SumatraPDF.exe")
          .setValue(this.plugin.settings.pdfViewer)
          .onChange(async (v) => {
            this.plugin.settings.pdfViewer = v.trim();
            await this.plugin.saveSettings();
          })
      );

    // ── Bloc d'aide ────────────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Utilisation" });
    const help = containerEl.createEl("div");
    help.innerHTML = `
      <p>Ajoutez ces propriétés dans le frontmatter de votre note :</p>
      <pre>---
titre: Mon document
sous_titre: Description courte
version: "1.2"
---</pre>
      <p>Puis clic droit sur la note → <strong>Générer le PDF</strong>,
      ou utilisez la palette de commandes.</p>
      <p>La date est toujours remplacée par la date du jour.</p>
    `;
  }
}

module.exports = PandocTypstExportPlugin;