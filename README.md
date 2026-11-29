<p align="center"><img src="assets/readme/header.svg" width="100%" alt="ecmcp : EcoleDirecte dans Claude, serveur MCP stdio et connecteur distant OAuth" /></p>

<p align="center">
<img src="https://img.shields.io/badge/Node.js%2020%2B-282828?style=for-the-badge&logo=nodedotjs&logoColor=b8bb26&labelColor=282828" alt="Node.js 20+" />
<img src="https://img.shields.io/badge/TypeScript-282828?style=for-the-badge&logo=typescript&logoColor=83a598&labelColor=282828" alt="TypeScript" />
<img src="https://img.shields.io/badge/MCP-282828?style=for-the-badge&logo=anthropic&logoColor=ebdbb2&labelColor=282828" alt="MCP" />
<img src="https://img.shields.io/badge/OAuth%202.1-282828?style=for-the-badge&logo=auth0&logoColor=fe8019&labelColor=282828" alt="OAuth 2.1" />
<img src="https://img.shields.io/badge/Docker-282828?style=for-the-badge&logo=docker&logoColor=83a598&labelColor=282828" alt="Docker" />
<img src="https://img.shields.io/badge/licence-AGPL--3.0-fabd2f?style=for-the-badge&labelColor=282828" alt="AGPL-3.0" />
</p>

<p align="center">
<a href="#deploy"><img src="https://img.shields.io/badge/d%C3%A9ploiement%20sur%20un%20vps-fabd2f?style=for-the-badge&labelColor=1d2021" alt="Déploiement sur un VPS (connecteur Claude.ai)" /></a>
<a href="#features"><img src="https://img.shields.io/badge/features-b8bb26?style=for-the-badge&labelColor=1d2021" alt="Features (v0.1)" /></a>
<a href="#quick-start"><img src="https://img.shields.io/badge/quick%20start-8ec07c?style=for-the-badge&labelColor=1d2021" alt="Quick Start" /></a>
<a href="#mcp-tools"><img src="https://img.shields.io/badge/mcp%20tools-83a598?style=for-the-badge&labelColor=1d2021" alt="MCP Tools" /></a>
</p>

Local [Model Context Protocol](https://modelcontextprotocol.io/) server (stdio) for [EcoleDirecte](https://www.ecoledirecte.com), the French platform used by students, families, and teachers for homework, messaging, calendars, and more.

<a name="deploy"></a>
<p><img src="assets/readme/title-deploy.svg" width="100%" alt="Déploiement sur un VPS (connecteur Claude.ai)" /></p>

<p align="center"><img src="assets/readme/architecture.svg" width="100%" alt="Claude.ai, HTTPS, reverse proxy, HTTP, conteneur :3000, api.ecoledirecte.com ; volume /data : credentials.json, session.json, oauth.json" /></p>

### 1. Prérequis

- Un VPS avec Docker et Docker Compose.
- Un sous-domaine (ex. `ecoledirecte.example.com`) qui pointe vers le VPS, servi en **HTTPS** par ton reverse proxy.

### 2. Installation avec le script (recommandé)

```bash
git clone <ce dépôt> ecoledirecte-mcp && cd ecoledirecte-mcp
./deploy.sh
```

Le script :
1. te demande l'URL publique, le mot de passe admin (Entrée = en générer un) et les identifiants EcoleDirecte de
   l'élève, puis écrit `.env` en 600 ;
2. construit l'image ;
3. **se connecte à EcoleDirecte et t'affiche la question de sécurité dans le terminal** (ou te demande le code
   TOTP). La réponse est mémorisée pour les connexions suivantes ;
4. démarre le serveur, attend qu'il soit `healthy` et t'indique l'URL à ajouter dans Claude.ai.

Relancer `./deploy.sh` sert aussi aux mises à jour : il propose de garder la configuration existante.
`./deploy.sh --no-build` redémarre sans reconstruire.

<details>
<summary>Installation manuelle (sans le script)</summary>

```bash
cp .env.example .env && chmod 600 .env
openssl rand -base64 24   # à mettre dans ADMIN_PASSWORD
nano .env                 # PUBLIC_URL, ADMIN_PASSWORD, ECOLEDIRECTE_IDENTIFIANT, ECOLEDIRECTE_MOTDEPASSE
docker compose build
docker compose run --rm ecoledirecte-mcp node dist/login.js   # question de sécurité
docker compose up -d
docker compose logs -f    # doit afficher « MCP endpoint ready at https://…/mcp »
```

Dans le `.env`, mets les valeurs entre guillemets doubles et échappe `\`, `"` et `$` (`\\`, `\"`, `\$`).
</details>

Le serveur refuse de démarrer si `PUBLIC_URL` n'est pas en `https://` ou si `ADMIN_PASSWORD` fait moins de 12 caractères.

### 3. Reverse proxy

Fais pointer `https://<ton-domaine>` vers le conteneur, en conservant le header `Host` (c'est le comportement par défaut
de Caddy, Traefik et Nginx Proxy Manager). Toutes les routes doivent être relayées : `/mcp`, `/authorize`, `/token`,
`/register`, `/revoke`, `/oauth/approve` et `/.well-known/*`.

- **Proxy installé sur l'hôte** (Nginx, Caddy…) : cible `http://127.0.0.1:3000`. Le `docker-compose.yml` publie le port
  uniquement sur `127.0.0.1`.
- **Proxy dans Docker** (Traefik, NPM…) : dans `docker-compose.yml`, supprime le bloc `ports`, décommente `networks`,
  remplace `proxy` par le nom du réseau de ton proxy, puis cible `http://ecoledirecte-mcp:3000`.

Exemple Nginx :

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Si plusieurs proxies se suivent (par exemple Cloudflare puis Nginx), mets `TRUST_PROXY=2` pour que la limite de tentatives
s'applique à la vraie IP du client.

### 4. Ajouter le connecteur dans Claude.ai

1. Claude.ai → **Paramètres → Connecteurs → Ajouter un connecteur personnalisé**.
2. URL : `https://<ton-domaine>/mcp`. Laisse vides les champs OAuth Client ID et Secret : Claude s'inscrit tout seul.
3. Une page **« Autoriser l'accès à EcoleDirecte »** s'ouvre : saisis `ADMIN_PASSWORD`, puis **Autoriser**.

Claude reçoit un token d'accès valable 1 h, renouvelé automatiquement grâce à un refresh token de 30 jours (changé à
chaque renouvellement). Les tokens survivent aux redémarrages du conteneur.

### 5. Connexion EcoleDirecte (question de sécurité)

La réponse à la question de sécurité est enregistrée dans `/data/credentials.json`. Les connexions suivantes, y
compris après un redémarrage, se font donc sans redemander. Si EcoleDirecte redemande une vérification plus tard,
deux options :

- **Terminal** : `./deploy.sh login`. Le script arrête le serveur, affiche la question, enregistre la réponse et
  redémarre le serveur.
- **Depuis Claude** : demande « Connecte-toi à EcoleDirecte ». Claude appelle l'outil `login`, te montre la question
  et les réponses possibles, puis envoie ton choix avec `submit_doubleauth` (ou `submit_totp` pour un code TOTP).

Pour vérifier l'état : « Quel est le statut de connexion EcoleDirecte ? » (outil `auth_status`).

### Sécurité

- Seul le détenteur de `ADMIN_PASSWORD` peut autoriser un client. Au bout de 5 mauvais mots de passe, la demande est
  annulée, et la page est limitée à 20 envois par IP toutes les 15 minutes. Après 50 mots de passe faux en 24 heures,
  toutes IP confondues, la page se bloque : attends, ou redémarre le conteneur pour la débloquer.
- La page d'autorisation affiche l'identifiant du connecteur, sa date d'enregistrement et son adresse de retour.
  N'autorise que si tu viens d'ajouter ou de reconnecter le connecteur toi-même : quelqu'un d'autre peut t'envoyer un
  lien qui ouvre cette page pour son propre compte Claude.
- Les clients OAuth ne peuvent enregistrer que des URL de retour sur `claude.ai` / `claude.com`
  (`OAUTH_ALLOWED_REDIRECT_HOSTS`), ce qui empêche d'utiliser la page pour envoyer un code d'accès vers un autre site.
- Les tokens sont stockés hachés (SHA-256) dans `/data/oauth.json` (0600). Chaque token n'est accepté que pour la ressource `/mcp`.
- Les requêtes dont le header `Host` n'est pas celui de `PUBLIC_URL` sont refusées.
- Le conteneur tourne en utilisateur non-root. `/data` est en 0700.
- En mode distant, les outils `import_session`, `logout` et `logout_full` n'existent pas : un texte lu dans les données
  EcoleDirecte ne peut pas pousser Claude à lire un fichier du serveur ou à effacer la session. Pour refaire la
  connexion, utilise `./deploy.sh login`.
- Les pièces jointes ne sont téléchargées que depuis `https://*.ecoledirecte.com`, jusqu'à 20 Mo : les cookies et
  jetons de session ne partent jamais vers un autre site.
- Les noms de profil sont limités à `a-z`, `0-9`, `-` et `_` (32 caractères), pour qu'ils ne puissent pas sortir de `/data`.
- **Révoquer tous les accès** : `./deploy.sh revoke`, puis reconnecte le connecteur dans Claude.ai. Change aussi
  `ADMIN_PASSWORD` dans `.env` si tu penses qu'il a fuité.
- `/data/credentials.json` contient le mot de passe EcoleDirecte **en clair** (protégé en 0600 dans le volume). Une
  sauvegarde du volume le contient aussi : garde-la au même niveau de protection que `.env`.
- Ce serveur utilise l'API privée d'EcoleDirecte (rétro-ingénierie, sans API officielle) : elle peut changer sans
  préavis.

### Mise à jour et sauvegarde

```bash
git pull && docker compose up -d --build
docker run --rm -v ecoledirecte-mcp_ecoledirecte-data:/data -v "$PWD":/backup alpine tar czf /backup/ed-data.tgz -C /data .
```

(Le nom du volume dépend du dossier du projet : `docker volume ls` pour le retrouver.)

### Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `PUBLIC_URL` | aucune (obligatoire) | Origine HTTPS publique, sans chemin |
| `ADMIN_PASSWORD` | aucune (obligatoire, ≥ 12 car.) | Mot de passe de la page d'autorisation OAuth |
| `ECOLEDIRECTE_IDENTIFIANT` / `ECOLEDIRECTE_MOTDEPASSE` | aucune | Écrits dans `/data/credentials.json` au démarrage |
| `ALLOWED_HOSTS` | hôte de `PUBLIC_URL` | Valeurs de `Host` acceptées (séparées par des virgules) |
| `OAUTH_ALLOWED_REDIRECT_HOSTS` | `claude.ai,claude.com` | Domaines de redirection OAuth autorisés |
| `TRUST_PROXY` | `1` | Nombre de proxies de confiance devant le conteneur (réglage Express `trust proxy`) |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Écoute du serveur HTTP |
| `ECOLEDIRECTE_DATA_DIR` | `/data` (image Docker) | Dossier de la session, des identifiants et de `oauth.json` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` ou `error` |

Sans Docker : `npm ci && npm run build && npm run start:http` avec les mêmes variables.

<a name="features"></a>
<p><img src="assets/readme/title-features.svg" width="100%" alt="Features (v0.1)" /></p>

- **Direct login**: authenticates via the EcoleDirecte private API with the GTK bootstrap + credential POST flow.
- **TOTP 2FA**: handles the two-factor continuation when the account requires it.
- **Secure identity question**: handles the non-TOTP double-auth flow that asks the user to answer a verification question, then replays the login with the returned challenge proof.
- **Session import**: import an existing session from a browser-export JSON file, validated against the live API.
- **Session validation**: imported and restored sessions are probed through `rdt/sondages.awp` before being treated as authenticated; stale sessions are automatically cleared and fall back to saved credentials when available.
- **Named auth profiles**: manage separate credential sets (e.g. `parent` and `teacher`) under `~/.ecoledirecte/profiles/<name>/`. All auth tools accept an optional `profile` parameter to switch contexts.
- **Multi-family context switching**: when a session includes browser account metadata, data tools automatically renew the live token context with `renewtoken.awp` before requesting another family account.
- **Family messagerie**: lists family-level messages through the authenticated `familles/{id}/messages.awp` route.
- **Family message detail**: opens a selected family message read-only, decodes its content, and mirrors the web UI behavior that may mark it as read.
- **Student messagerie**: lists student-level messages through the authenticated `eleves/{id}/messages.awp` route.
- **Student notes**: returns period summaries and grade rows through the authenticated `eleves/{id}/notes.awp` route.
- **Student accounts**: a student login (`typeCompte` `E`) is exposed as its own student, so every student tool works with it.
- **Student profile**: returns student identity and class metadata through the authenticated `eleves/{id}.awp` route.
- **Cahier de textes**: returns homework grouped by day through the authenticated `Eleves/{id}/cahierdetexte.awp` route.
- **Cahier de textes detail**: returns decoded homework content, lesson content, and typed attachment metadata for a selected day through the authenticated `Eleves/{id}/cahierdetexte/{date}.awp` route.
- **Cahier de textes attachment download**: downloads a selected homework or lesson attachment when the day-detail payload exposes either a direct file URL or telechargement-backed file identifiers.
- **Vie scolaire**: returns absences, dispenses, sanctions, and settings through the authenticated `eleves/{id}/viescolaire.awp` route.
- **Carnet de correspondance**: lists correspondence entries and follow-ups through the authenticated `eleves/{id}/eleveCarnetCorrespondance.awp` route.
- **Sessions RDV**: returns appointment sessions plus invitee metadata through the authenticated `E/{id}/sessionsRdv.awp` route.
- **Vie de la classe**: returns class-scoped data through the authenticated `Classes/{classId}/viedelaclasse.awp` route.
- **Emploi du temps**: returns timetable events grouped by day through the authenticated `E/{id}/emploidutemps.awp` route.
- **Family documents**: returns family-level documents grouped by category (factures, notes, vie scolaire, administratifs, inscriptions, entreprises) through the authenticated `familledocuments.awp` route.
- **Family invoices**: lists family-level invoices and signature documents through the authenticated `factures.awp` route.
- **Teacher messagerie**: lists teacher-level messages through the authenticated `enseignants/{id}/messages.awp` route.
- **Teacher message detail**: opens a selected teacher message read-only, decodes its HTML content, and mirrors the teacher UI behavior that may mark it as read.
- **Teacher emploi du temps**: returns teacher timetable events for a date range through the authenticated `P/{id}/emploidutemps.awp` route.
- **Teacher classes**: lists classes assigned to the teacher from account metadata.
- **Teacher class students**: returns the roster of students in a specific class through the authenticated `classes/{classId}/eleves.awp` route.
- **Teacher class carnet de correspondance**: returns the class-scoped carnet overview used by the teacher UI, including roster, correspondence entries, sanction or incident requests, and follow-up categories.
- **Teacher student carnet de correspondance**: returns the student modal data preloaded by the teacher carnet screen: profile, correspondence history, school-life data, and RDV sessions.
- **Teacher attendance targets**: lists teacher attendance classes, groups, and suggested time slots by combining account metadata with the attendance grid exposed by `niveauxListe.awp`.
- **Teacher attendance roster**: returns the attendance roster for a selected class or group and time window through the authenticated `classes/{entityId}/eleves.awp` or `groupes/{entityId}/eleves.awp` route, including per-student stage, dispense, prior-absence, and device flags.
- **Teacher cahier de textes**: returns teacher session slots for a date range through the authenticated `cahierdetexte/loadslots/{dateDebut}/{dateFin}.awp` route, including inline homework and lesson-content details.
- **Teacher rooms**: lists available rooms through the authenticated `salles.awp` route.
- **Teacher note settings**: returns grading configuration through the authenticated `enseignants/{id}/parametrages.awp` route.
- **Teacher gradebook catalog**: returns the full gradebook navigation model (establishments, classes, groups, periods, subjects, council dates, attendance grid) through the authenticated `niveauxListe.awp` route.
- **Teacher gradebook notes**: returns the populated grade grid for a selected class or group, period, and subject through the authenticated `enseignants/{id}/{typeEntity}/{entityId}/periodes/{periodCode}/matieres/{subjectCodeOrId}/notes.awp` route.
- **Teacher gradebook appreciations**: returns per-student appreciation content plus predefined appreciation templates for a selected class or group and subject through the authenticated `enseignants/{id}/{typeEntity}/{entityId}/periodes/ALL/matieres/{subjectCodeOrId}/appreciations.awp` and `Enseignant/{id}/{typeEntity}/{entityId}/appreciationsPredefinies.awp` routes.
- **Teacher LSL / Parcoursup classes**: lists the classes, students, subject catalogs, and shared notation or appreciation catalogs returned by the teacher `LSL` screen.
- **Teacher LSL / Parcoursup student detail**: returns a scoped student detail with exam opinions, engagements, subject appreciations, and competency evaluations from the teacher `LSL` payload.
- **Teacher council targets**: lists the principal-professor classes and available council periods exposed by `ConseilDeClasse`, derived from the authenticated `niveauxListe.awp` route.
- **Teacher council detail**: returns council student rows, mention options, class appreciation settings, and both principal-professor and teacher predefined appreciation templates through the authenticated `enseignants/{id}/{typeEntity}/{entityId}/periodes/{periodCode}/conseilDeClasse.awp`, `Prof Principal/{id}/{typeEntity}/{entityId}/appreciationsPredefinies.awp`, and `Enseignant/{id}/{typeEntity}/{entityId}/appreciationsPredefinies.awp` routes.
- **Credential & session persistence**: saves auth material locally under `~/.ecoledirecte/` with strict file permissions (0600/0700). The credentials file path can be customized via `ECOLEDIRECTE_CREDENTIALS_FILE`.
- **Structured logging**: all sensitive data (passwords, tokens, cookies) is automatically redacted from log output.

<a name="quick-start"></a>
<p><img src="assets/readme/title-quick-start.svg" width="100%" alt="Quick Start" /></p>

```bash
npm install
npm run build
```

### Use with an MCP client

Configure your MCP client to launch this server via stdio:

```json
{
  "mcpServers": {
    "ecoledirecte": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": "/path/to/ecmcp"
    }
  }
}
```

### Credentials file

The `login` tool reads credentials from a JSON file instead of accepting them as arguments.

1. **Default location:** `~/.ecoledirecte/credentials.json`
2. **Custom location:** set the `ECOLEDIRECTE_CREDENTIALS_FILE` environment variable to the absolute path of your credentials file.

Create the file with this structure:

```json
{
  "identifiant": "your-username",
  "motdepasse": "your-password",
  "fa": [
    {
      "cn": "optional-replay-cn",
      "cv": "optional-replay-cv",
      "uniq": false
    }
  ]
}
```

`fa` is optional. The server now writes reusable secure-question replay data back into this file automatically after a successful secure-question login so later `login` calls can skip repeating that challenge when EcoleDirecte still accepts the saved factor.

Keep the file permissions restrictive:

```bash
chmod 600 ~/.ecoledirecte/credentials.json
```

To use a custom path:

```json
{
  "mcpServers": {
    "ecoledirecte": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": "/path/to/ecmcp",
      "env": {
        "ECOLEDIRECTE_CREDENTIALS_FILE": "/secure/path/credentials.json"
      }
    }
  }
}
```

### Named profiles

When you need separate credentials for different account types (e.g. a parent account and a teacher account), use the `profile` parameter on auth tools:

```
login { "profile": "parent" }    → uses ~/.ecoledirecte/profiles/parent/credentials.json
login { "profile": "teacher" }   → uses ~/.ecoledirecte/profiles/teacher/credentials.json
```

Each profile stores its own `credentials.json` and `session.json` under `~/.ecoledirecte/profiles/<name>/`. The active profile is tracked in `~/.ecoledirecte/profiles.json`.

Create profile credentials:

```bash
mkdir -p ~/.ecoledirecte/profiles/teacher
cat > ~/.ecoledirecte/profiles/teacher/credentials.json <<'EOF'
{
  "identifiant": "teacher-username",
  "motdepasse": "teacher-password"
}
EOF
chmod 600 ~/.ecoledirecte/profiles/teacher/credentials.json
```

When no profile is specified, tools use the legacy default paths (`~/.ecoledirecte/credentials.json` and `session.json`).

<a name="mcp-tools"></a>
<p><img src="assets/readme/title-mcp-tools.svg" width="100%" alt="MCP Tools" /></p>

| Tool | Description |
|------|-------------|
| `login` | Authenticate using credentials from the configured file. Optional `profile` to select a named credential set. |
| `submit_totp` | Complete 2FA with a TOTP code |
| `submit_doubleauth` | Answer the identity-verification question shown after login |
| `import_session` | Load a session from a browser-export JSON file and validate it. Optional `profile`. |
| `auth_status` | Check current authentication state and active profile (read-only) |
| `validate_session` | Validate the current session against the live API. Optional `profile`. |
| `list_family_messages` | List family-level messages for the authenticated family account |
| `get_family_message_detail` | Get the full content of a selected family message (may mark it as read) |
| `list_student_messages` | List student-level messages for one or more students (sequential) |
| `get_student_notes` | Get student notes plus period averages for one or more students |
| `get_student_profile` | Get identity and class metadata for one or more students |
| `get_student_cahier_de_textes` | Get student homework grouped by day for one or more students |
| `get_student_cahier_de_textes_day` | Get decoded homework content and lesson content for one or more students on a specific date |
| `download_student_cahier_de_textes_attachment` | Download a selected homework or lesson attachment from a student cahier de textes day detail |
| `get_student_vie_scolaire` | Get student absences, dispenses, sanctions, and settings for one or more students |
| `list_student_carnet_correspondance` | List carnet de correspondance entries for one or more students |
| `list_student_sessions_rdv` | List appointment sessions and invitee metadata for one or more students |
| `get_class_vie_de_la_classe` | Get class-level vie de la classe data for one or more students' classes |
| `get_student_emploi_du_temps` | Get timetable events grouped by day for one or more students |
| `get_family_documents` | Get family-level documents grouped by category |
| `list_family_invoices` | List family-level invoices and signature documents |
| `list_teacher_messages` | List messages for the authenticated teacher account |
| `get_teacher_message_detail` | Get the full content of a selected teacher message |
| `get_teacher_emploi_du_temps` | Get teacher timetable for a date range (`dateDebut`, `dateFin`) |
| `list_teacher_classes` | List classes assigned to the teacher (from account metadata) |
| `get_teacher_class_students` | Get the student roster for a class (`classId`) |
| `get_teacher_class_carnet_correspondance` | Get the teacher carnet de correspondance overview for a class (`classId`) |
| `get_teacher_student_carnet_correspondance` | Get the teacher-side carnet de correspondance student detail bundle (`studentId`) |
| `list_teacher_attendance_targets` | List teacher attendance classes, groups, and suggested time slots |
| `get_teacher_cahier_de_textes` | Get teacher cahier de textes slots for a date range, with optional class/group and subject filters |
| `get_teacher_attendance_roster` | Get the attendance roster for a selected class or group and time window (`entityId`, `entityType`, `startTime`, `endTime`) |
| `list_teacher_rooms` | List available rooms for the teacher's establishment |
| `get_teacher_note_settings` | Get grading configuration (components, homework types, establishment parameters) |
| `get_teacher_gradebook_catalog` | Get the full gradebook navigation catalog (establishments, classes, groups, periods, subjects, council dates, attendance grid) |
| `get_teacher_gradebook_notes` | Get the populated grade grid for a selected class or group, period, and subject |
| `get_teacher_gradebook_appreciations` | Get teacher appreciation data plus predefined appreciation templates for a selected class or group and subject |
| `list_teacher_lsl_classes` | List teacher LSL / Parcoursup classes, student choices, subject catalogs, and shared notation labels |
| `get_teacher_lsl_student_detail` | Get a scoped teacher LSL / Parcoursup student detail (`classId`, `studentId`) |
| `list_teacher_council_targets` | List principal-professor council classes and their available periods |
| `get_teacher_council_detail` | Get council student rows, mention options, class appreciation settings, and predefined appreciation templates for a selected class and period |
| `logout` | Clear the session (keeps saved credentials). Optional `profile`. |
| `logout_full` | Clear both session and saved credentials. Optional `profile`. |

If multiple family accounts or students are available, pass `accountId` and/or `studentId`. When the imported or authenticated session includes browser account metadata such as `idLogin` and `current`, the server automatically switches to the requested family context before calling the private API. The tool error payload lists the available choices when selection is ambiguous.

Student-scoped tools accept an optional `students` array of `{studentId, accountId?}` targets. When omitted, the tool queries all known students sequentially, switching account context and renewing the token between each call. All tool calls are serialized to prevent concurrent API requests from causing stale-token conflicts.

Teacher tools use the `apip.ecoledirecte.com` host observed in live browser traffic, rather than the standard `api.ecoledirecte.com` used by family/student routes.

<a name="session-export"></a>
<p><img src="assets/readme/title-session-export.svg" width="100%" alt="Browser Session Export Format" /></p>

To import an existing browser session, create a JSON file with this structure:

```json
{
  "token": "<X-Token value from authenticated requests>",
  "twoFaToken": "<2FA-Token value from authenticated requests>",
  "cookies": {
    "GTK": "<GTK cookie value>",
    "...": "other cookies"
  },
  "xGtk": "<X-GTK header value>",
  "accounts": [
    {
      "id": 828,
      "type": "1",
      "name": "Jane Doe",
      "establishment": "My School",
      "idLogin": 4229759,
      "main": true,
      "current": true,
      "students": [
        {
          "id": 1154,
          "name": "Antonin Doe",
          "classId": 18,
          "className": "3B",
          "classCode": "3B",
          "establishment": "My School"
        }
      ]
    }
  ],
  "version": "4.96.3"
}
```

For multi-family accounts, prefer a browser-style export that preserves each account's `idLogin` and `current` fields so the server can reproduce the live `renewtoken.awp` account switch. Then use the `import_session` tool with the file path.

<a name="auth-flow"></a>
<p><img src="assets/readme/title-auth-flow.svg" width="100%" alt="Auth Flow (Reverse-Engineered)" /></p>

1. **Bootstrap GET** → `https://api.ecoledirecte.com/v3/login.awp?gtk=1&v=4.96.3`
   - Obtains GTK cookie and header values needed for authentication.

2. **Login POST** → `https://api.ecoledirecte.com/v3/login.awp?v=4.96.3`
   - Content-Type: `application/x-www-form-urlencoded`
   - Body: `data=<url-encoded JSON>` with `{identifiant, motdepasse, isReLogin, uuid, fa}`
   - Headers: `X-GTK` from bootstrap, cookies from bootstrap.

3. **Response handling:**
   - Code `200` → authenticated, token in response.
  - Code `250` with `data.totp=true` → TOTP required.
  - Code `250` with `data.totp=false` → secure question required; fetch the question with `POST /v3/connexion/doubleauth.awp?verbe=get&v=4.96.3`, submit the chosen answer to `...verbe=post`, then replay `login.awp` with the returned `cn`/`cv` values inside the `fa` array. On success the reusable `fa` value is persisted back to `credentials.json` for future logins.
   - Code `505` → invalid credentials.
   - Code `516`/`535` → account blocked.
   - Code `521` → session/token expired.

4. **Session validation (probe):**
  - Imported and restored sessions are probed with `POST /v3/rdt/sondages.awp?verbe=get&v=4.96.3` and `data={}`.
   - If the probe returns code `200`, the session is promoted to authenticated.
   - If the probe returns code `521` (expired), the persisted session is cleared and the server falls back to saved credentials if available.

5. **Cross-family context switch:**
  - When a request targets another family account, the browser renews the session with `POST /v3/renewtoken.awp?verbe=post&v=4.96.3` and `data={"idUser":<account.idLogin>,"uuid":""}`.
  - The response rotates `X-Token`, `2FA-Token`, and cookies, and the server persists that updated authenticated context before retrying the data route.

<a name="data-routes"></a>
<p><img src="assets/readme/title-data-routes.svg" width="100%" alt="Data Routes (Reverse-Engineered)" /></p>

- **Family messages** → `POST /v3/familles/{familyId}/messages.awp?force=false&typeRecuperation=received&idClasseur=0&orderBy=date&order=desc&query=&onlyRead=&page=0&itemsPerPage=100&getAll=0&verbe=get&v=4.96.3`
- **Family message detail** → `POST /v3/familles/{familyId}/messages/{messageId}.awp?verbe=get&mode=destinataire&v=4.96.3` with `data={"anneeMessages":"2025-2026"}`; this mirrors opening the message in the UI and can mark it as read
- **Student messages** → `POST /v3/eleves/{studentId}/messages.awp?force=false&typeRecuperation=received&idClasseur=0&orderBy=date&order=desc&query=&onlyRead=&page=0&itemsPerPage=100&getAll=0&verbe=get&v=4.96.3`
- **Student notes** → `POST /v3/eleves/{studentId}/notes.awp?verbe=get&v=4.96.3`
- **Student profile** → `POST /v3/eleves/{studentId}.awp?verbe=get&v=4.96.3` with `data={"anneeScolaire":""}`
- **Student cahier de textes** → `POST /v3/Eleves/{studentId}/cahierdetexte.awp?verbe=get&v=4.96.3`
- **Student cahier de textes day detail** → `POST /v3/Eleves/{studentId}/cahierdetexte/{date}.awp?verbe=get&v=4.96.3` with decoded `aFaire.contenu`, decoded `contenuDeSeance.contenu`, plus attachment arrays such as `documents`, `ressourceDocuments`, and `documentsRendus`
- **Student cahier de textes attachment file download** → `GET /v3/telechargement.awp?verbe=get&fichierId={fileId}&leTypeDeFichier={fileType}&v=4.96.3`; homework attachments observed in the live student UI use `leTypeDeFichier=FICHIER_CDT`
- **Student vie scolaire** → `POST /v3/eleves/{studentId}/viescolaire.awp?verbe=get&v=4.96.3`
- **Student carnet de correspondance** → `POST /v3/eleves/{studentId}/eleveCarnetCorrespondance.awp?verbe=get&v=4.96.3`
- **Student sessions RDV** → `POST /v3/E/{studentId}/sessionsRdv.awp?verbe=get&v=4.96.3`
- **Class vie de la classe** → `POST /v3/Classes/{classId}/viedelaclasse.awp?verbe=get&v=4.96.3`
- **Student emploi du temps** → `POST /v3/E/{studentId}/emploidutemps.awp?verbe=get&v=4.96.3`
- **Family documents** → `POST /v3/familledocuments.awp?archive=&verbe=get&v=4.96.3`
- **Family invoices** → `POST /v3/factures.awp?verbe=get&v=4.96.3`
- **Teacher messages** → `POST /v3/enseignants/{teacherId}/messages.awp?force=false&typeRecuperation=received&...&verbe=get&v=4.96.3`
- **Teacher message detail** → `POST /v3/enseignants/{teacherId}/messages/{messageId}.awp?verbe=get&mode=destinataire&v=4.96.3` with `data={"anneeMessages":"2025-2026"}`
- **Teacher emploi du temps** → `POST /v3/P/{teacherId}/emploidutemps.awp?verbe=get&v=4.96.3` with `data={"dateDebut":"YYYY-MM-DD","dateFin":"YYYY-MM-DD","avecTpiTemp":false}`
- **Teacher class students** → `POST /v3/classes/{classId}/eleves.awp?verbe=get&v=4.96.3`
- **Teacher class carnet de correspondance** → `POST /v3/classes/{classId}/carnetCorrespondance.awp?verbe=get&showAll=0&v=4.96.3`
- **Teacher student profile from carnet modal** → `POST /v3/eleves/{studentId}.awp?verbe=get&v=4.96.3` on `apip.ecoledirecte.com`, with `data={"anneeScolaire":""}`
- **Teacher student carnet de correspondance from carnet modal** → `POST /v3/eleves/{studentId}/eleveCarnetCorrespondance.awp?verbe=get&v=4.96.3` on `apip.ecoledirecte.com`
- **Teacher student vie scolaire from carnet modal** → `POST /v3/eleves/{studentId}/viescolaire.awp?verbe=get&v=4.96.3` on `apip.ecoledirecte.com`
- **Teacher student sessions RDV from carnet modal** → `POST /v3/E/{studentId}/sessionsRdv.awp?verbe=get&v=4.96.3` on `apip.ecoledirecte.com`
- **Teacher attendance targets** → `POST /v3/niveauxListe.awp?verbe=get&v=4.96.3` with the attendance grid read from `data[].parametres.grille`
- **Teacher attendance roster** → `POST /v3/classes/{classId}/eleves.awp?verbe=get&v=4.96.3` or `POST /v3/groupes/{groupId}/eleves.awp?verbe=get&v=4.96.3` with `data={"heureDebut":"HH:MM","heureFin":"HH:MM"}`
- **Teacher cahier de textes** → `POST /v3/cahierdetexte/loadslots/{dateDebut}/{dateFin}.awp?verbe=get&v=4.96.3` with inline `aFaire` and `seance` content blocks already present in the response
- **Teacher rooms** → `POST /v3/salles.awp?verbe=get&v=4.96.3`
- **Teacher note settings** → `POST /v3/enseignants/{teacherId}/parametrages.awp?verbe=get&v=4.96.3`
- **Teacher gradebook notes** → `POST /v3/enseignants/{teacherId}/{typeEntity}/{entityId}/periodes/{periodCode}/matieres/{subjectCodeOrId}/notes.awp?verbe=get&v=4.96.3`
- **Teacher gradebook appreciations** → `POST /v3/enseignants/{teacherId}/{typeEntity}/{entityId}/periodes/ALL/matieres/{subjectCodeOrId}/appreciations.awp?verbe=get&v=4.96.3`
- **Teacher predefined appreciations** → `POST /v3/Enseignant/{teacherId}/{typeEntity}/{entityId}/appreciationsPredefinies.awp?verbe=get&v=4.96.3`
- **Teacher LSL / Parcoursup** → `POST /v3/P/{teacherId}/LSL.awp?verbe=get&v=4.96.3`; returns shared catalogs plus per-class students and subjects in a single payload
- **Teacher council detail** → `POST /v3/enseignants/{teacherId}/{typeEntity}/{entityId}/periodes/{periodCode}/conseilDeClasse.awp?verbe=get&v=4.96.3`
- **Teacher council predefined appreciations** → `POST /v3/Prof%20Principal/{teacherId}/{typeEntity}/{entityId}/appreciationsPredefinies.awp?verbe=get&v=4.96.3` and `POST /v3/Enseignant/{teacherId}/{typeEntity}/{entityId}/appreciationsPredefinies.awp?verbe=get&v=4.96.3`
- Except for the student profile route above, all data routes use the standard `data={}` form body and require the authenticated `X-Token` and `2FA-Token` headers.

<a name="out-of-scope"></a>
<p><img src="assets/readme/title-out-of-scope.svg" width="100%" alt="Explicitly Out of Scope (v1)" /></p>

- SSO / OAuth / EduConnect federated login
- QR code or access-token login
- Account creation flows
- Password reset / update flows
- Direct browser profile reading

<a name="development"></a>
<p><img src="assets/readme/title-development.svg" width="100%" alt="Development" /></p>

```bash
npm test          # Run tests
npm run lint      # Type-check without emitting
npm run dev       # Watch mode compilation
LOG_LEVEL=debug   # Set for verbose logging (debug|info|warn|error)
```

<a name="structure"></a>
<p><img src="assets/readme/title-structure.svg" width="100%" alt="Project Structure" /></p>

```
src/
├── index.ts                          # stdio entrypoint
├── http.ts                           # HTTP entrypoint (Streamable HTTP + OAuth)
├── login.ts                          # Interactive terminal login (security question / TOTP)
├── cli/interactiveLogin.ts           # Prompt loop used by login.ts
├── bootstrap.ts                      # Shared wiring for both entrypoints
├── http/app.ts                       # Express app: /mcp, OAuth routes, health check
├── http/config.ts                    # Environment configuration (fail fast)
├── http/oauthProvider.ts             # Single-user OAuth provider + consent page
├── http/oauthStore.ts                # Hashed token / client persistence
├── server/tools.ts                   # Auth MCP tool definitions (with profile support)
├── server/dataTools.ts               # Family, student, and teacher MCP tool definitions
└── ecoledirecte/
    ├── logging.ts                    # Structured logging with redaction
    ├── api/
    │   ├── constants.ts              # Endpoints, headers, defaults
    │   ├── normalize.ts              # Auth/session response normalization
    │   ├── messages.ts               # Messaging response normalization
    │   ├── notes.ts                  # Notes response normalization
    │   ├── studentProfile.ts         # Student profile normalization
    │   ├── cahierDeTextes.ts         # Homework response normalization
    │   ├── vieScolaire.ts            # School-life response normalization
    │   ├── carnetCorrespondance.ts   # Correspondence response normalization
    │   ├── sessionsRdv.ts            # Appointment session response normalization
    │   ├── vieDeLaClasse.ts          # Class-life response normalization
    │   ├── emploiDuTemps.ts          # Timetable response normalization
    │   ├── familyDocuments.ts        # Family documents response normalization
    │   ├── familyInvoices.ts         # Family invoices response normalization
    │   ├── teacherAttendance.ts      # Teacher attendance roster normalization
    │   ├── teacherClassStudents.ts   # Teacher class roster normalization
    │   ├── teacherCouncil.ts         # Teacher conseil de classe normalization
    │   ├── teacherGradebookAppreciations.ts # Teacher appreciation normalization
    │   ├── teacherGradebookNotes.ts  # Teacher grade-grid normalization
    │   ├── teacherRooms.ts           # Teacher rooms normalization
    │   └── teacherNoteSettings.ts    # Teacher grading config normalization
    ├── auth/
    │   ├── types.ts                  # Auth state machine types (incl. profile & teacher metadata)
    │   ├── service.ts                # Login/TOTP/restore/profile orchestration
    │   ├── store.ts                  # Persistence interface (profile-aware)
    │   ├── fileStore.ts              # File-system persistence adapter (profile-aware)
    │   └── sessionImport.ts          # Browser-export file parser
    ├── data/
    │   └── service.ts                # Authenticated student, family, and teacher data access
    └── http/
        └── client.ts                 # Cookie-aware HTTP client
```

<a name="license"></a>
<p><img src="assets/readme/title-license.svg" width="100%" alt="License" /></p>

**[AGPL-3.0-or-later](LICENSE)**, avec une condition d'attribution (voir [NOTICE](NOTICE)).

- Tout projet qui reprend ce code, même en partie, doit être publié sous la même licence, avec son code source.
- Ça vaut aussi pour un service en ligne : une version modifiée qui tourne sur un serveur doit donner accès à son code.
- Toute copie doit garder visible, dans son README, la mention :
  `Basé sur ecmcp par SBlow : https://github.com/rootatsblowfr/ecmcp`

