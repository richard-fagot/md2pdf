---
titre: Guide d'utilisation – Exporter en PDF
tags:
  - guide
  - obsidian
---

Ce plugin transforme la note courante en PDF mis en page (page de titre, en-tête, sections numérotées) avec Pandoc et Typst.

> [!warning] Ce guide se lit dans Obsidian
> Ne l'exportez pas en PDF : le plugin interprète les `[[liens]]` et les images même dans les blocs de code, les exemples seraient donc altérés.

## L'essentiel en 3 étapes

1. Ajoutez les [[#Propriétés de la note|propriétés]] en tête de note.
2. Clic droit sur la note → **Générer le PDF**, ou `Ctrl+P` → **Générer le PDF**.
3. Choisissez l'emplacement et le nom du fichier, puis enregistrez.

Le nom proposé est construit à partir des propriétés. Annuler le sélecteur annule l'export.

> [!tip]
> Fermez l'ancien PDF avant de l'écraser : certains lecteurs verrouillent le fichier sous Windows.

## Installation et réglages

À vérifier une fois, sinon l'export échoue :

- [ ] **Pandoc et Typst** : dans un sous-dossier du plugin (détection automatique), ou chemins complets dans les réglages. Typst doit être en version 0.14 ou plus.
- [ ] **Logo** : fichier `assets/logo.webp` dans le dossier du plugin. Il est obligatoire et n'est pas fourni avec le dépôt.
- [ ] **Internet au premier export** : Typst télécharge le paquet `cheq` (cases à cocher), puis le garde en cache.
- [ ] **Police TeX Gyre Pagella** installée. Sans elle, l'export fonctionne avec une police de remplacement.

| Réglage | Si vide |
|---|---|
| Chemin de Pandoc / de Typst | Exécutable trouvé dans le dossier du plugin, sinon celui du système |
| Répertoire du template | Dossier `modele/` du plugin |
| Répertoire de sortie | Le sélecteur s'ouvre dans le dossier de la note |
| Application d'ouverture du PDF | Application par défaut du système |

**Ouvrir le PDF après génération** : active ou non l'ouverture automatique.

## Propriétés de la note

```yaml
---
projet: Mon projet
type: Spécifications générales
titre: Gestion des dossiers
sous_titre: Version de travail
version: "1.2"
statut: Brouillon
---
```

- Majuscules et espaces sont libres dans les noms : `Sous titre` équivaut à `sous_titre`. Les accents comptent.
- Mettez la version entre guillemets, sinon `1.10` devient `1.1`.
- Valeurs par défaut : `titre` = nom du fichier, `version` = 1.0, `date` = date du jour.
- `date` est imprimée telle quelle : écrivez `date: 24/12/2026` pour un format français. Une propriété de type Date sort en `2026-12-24`.

### Choisir le type de note

| `type` | Rendu | Propriétés utilisées |
|---|---|---|
| *(absent ou inconnu)* | Page de titre + contenu | `projet`, `titre`, `sous_titre`, `version`, `statut`, `date` |
| `Compte rendu` | Page de titre + contenu | `projet`, `sujet`, `version`, `statut`, `Date de la réunion` |
| `Spécifications générales` | Page de titre, table des matières, table des figures, contenu | `projet`, `titre`, `sous_titre`, `version`, `statut`, `date` |
| `Fragment de spécification` | Idem, avec titres remontés au premier niveau | Les mêmes |

> [!warning] Compte rendu
> Le titre vient de `sujet`, pas de `titre`, et `Date de la réunion` reste vide si vous ne la remplissez pas.

## Titres

- Les titres sont numérotés automatiquement : n'écrivez pas les numéros.
- Commencez par `#`. Une note qui commence par `##` est numérotée « 0.1 », sauf avec le type `Fragment de spécification`.

## Texte, listes et tableaux

- **Lignes vides** : ajoutées automatiquement autour des titres, listes, tableaux, callouts, images et blocs de code.
- **Saut de ligne** : un simple retour à la ligne est ignoré dans le PDF. Laissez une ligne vide, ou terminez la ligne par `\`.
- **Cases à cocher** : `- [ ]` et `- [x]` seulement. Les autres (`- [/]`…) sont imprimées telles quelles.
- **Tableaux** : largeurs de colonnes calculées automatiquement. Inutile d'ajuster les tirets.
- Les formules `$…$` et `$$…$$`, les notes de bas de page `[^1]` et les blocs de code sont pris en charge.

## Callouts

```markdown
> [!warning] Titre facultatif
> Contenu du callout.
```

| Aspect dans le PDF | Types Obsidian |
|---|---|
| Note (bleu) | `note`, `info`, `example`, `quote`, `abstract`, `summary`, `tldr`, et tout type inconnu |
| Conseil (vert) | `tip`, `hint`, `success`, `done` |
| Check (vert) | `check` |
| Important (gris) | `important`, `help`, `faq`, `todo` |
| Question (orange) | `question` |
| Attention (orange) | `warning` |
| Attention (rouge) | `caution`, `danger`, `bug`, `failure`, `fail`, `missing`, `error` |

> [!tip]
> - Évitez les callouts pliables (`[!note]-`) : le `-` apparaît dans le titre.
> - Le type ne doit contenir que des lettres : `[!mon-type]` n'est pas reconnu.

## Images

```markdown
![[schema.png]]
![[schema.png|300]]
![[schema.png|300x200]]
![[schema.png|Légende de la figure|300]]
```

La taille est un **maximum**, en pixels. Les proportions sont conservées, l'image n'est jamais agrandie et ne dépasse jamais la page.

Pour obtenir une **figure légendée**, mettez une légende et laissez l'image seule sur sa ligne.

> [!warning] Pour que l'image soit trouvée
> - Écrivez le **nom seul**, sans dossier : `![[schema.png]]`, pas `![[img/schema.png]]`.
> - Respectez les majuscules et l'extension.
> - Donnez un nom unique à chaque image : en cas d'homonymes, la première trouvée est utilisée.
> - N'utilisez pas la syntaxe `![](…)`, ni pour une image locale ni pour une image web : l'export échoue.

### Numéroter une figure et y renvoyer

```markdown
![[schema.png|Architecture générale|400]] ^fig-archi

Voir [[#^fig-archi]] ou [[#^fig-archi|le schéma]].
```

Le premier renvoi affiche « Fig. 1 », le second « le schéma ». Les deux sont cliquables.

> [!tip]
> - L'identifiant n'accepte que lettres sans accent, chiffres, `-` et `_`.
> - Il doit être **unique dans tout le document**, notes incluses comprises. Un doublon sur deux figures fait échouer l'export.
> - Placez les figures à référencer hors des callouts, sinon elles ne sont pas numérotées.

## Renvois et liens

Posez une ancre `^identifiant` en fin de ligne, ou seule sous un tableau. Elle est invisible dans le PDF.

```markdown
## Règles de calcul ^regles

Voir [[#^regles]] ou [[#^regles|les règles]].
```

Sans texte choisi, le renvoi vers un titre affiche le nom de la section.

| Vous écrivez | Dans le PDF |
|---|---|
| `[[#^id]]` | Lien cliquable, si l'ancre est dans le document |
| `[[#Titre]]` | Texte en italique, **non cliquable** : préférez une ancre |
| `[[Autre note]]` | Texte en italique |
| `[[annexe.pdf]]` | Lien cliquable vers le fichier |
| `[texte](https://…)` | Lien web cliquable |

Dans un tableau, échappez la barre : `[[#^regles\|les règles]]`.

### Annexes

`[[annexe.pdf]]`, `[[processus.bpmn]]` ou tout fichier du vault autre qu'une note devient un lien **relatif au dossier du PDF**.

> [!tip]
> Générez le PDF à son emplacement définitif, puis livrez PDF et annexes en gardant la même arborescence. Déplacer le PDF seul casse les liens.

### « Référencé par… »

Quand un titre porte une ancre (`## Titre ^id`), le PDF liste en fin de section les sections qui y renvoient. C'est automatique : rien à écrire. Les renvois venant de notes absentes du PDF y figurent aussi, en texte simple.

> [!warning] Avant une diffusion externe
> Relisez ces listes : elles peuvent révéler les noms d'autres notes de votre vault.

## Inclure d'autres notes

```markdown
![[Ma note]]
![[Ma note#Un titre]]
![[Ma note#^identifiant]]
```

Respectivement : toute la note, une section, un bloc (ou toute la section si l'ancre est sur un titre). Les propriétés de la note incluse sont ignorées.

> [!tip]
> - Les niveaux de titre sont conservés : une note à insérer sous un `#` doit commencer par `##`.
> - Les inclusions en cascade fonctionnent, jusqu'à 10 niveaux environ. Les boucles sont ignorées avec un avertissement.

Pour un PDF multi-chapitres, créez une note maître qui ne contient que les propriétés et les inclusions.

## Ce qui ne passe pas dans le PDF

| Syntaxe | Résultat | À la place |
|---|---|---|
| `%%commentaire%%` | **Imprimé tel quel** | `<!-- commentaire -->` |
| `==surligné==` | Signes `==` visibles | `**gras**` |
| Bloc `mermaid` | Code source affiché | Exporter le schéma en image |
| `![[document.pdf]]` | Première page, comme image | `[[document.pdf]]` |
| Balises HTML | Ignorées, le texte reste | Markdown |

## En cas de problème

| Symptôme | À vérifier |
|---|---|
| « Image introuvable » | Nom exact, sans dossier |
| « Section introuvable » / « Note introuvable » | Titre, ancre ou note renommés |
| « Modèle Typst introuvable » | Réglage *Répertoire du template* |
| « Erreur de conversion » | Chemin de Pandoc |
| « Erreur de compilation Typst » | Logo présent, chemin de Typst, image en `![](…)`, identifiant de figure en double, PDF ouvert ailleurs, Internet au premier export |

Pour le détail, ouvrez la console avec `Ctrl+Maj+I`, onglet **Console**. En cas d'erreur, les fichiers temporaires sont conservés et leur dossier est indiqué dans le message.

> [!tip] Trouver la cause rapidement
> Exportez une note minimale d'une ligne. Si elle échoue, le problème vient de l'installation. Sinon, il vient du contenu de votre note.
