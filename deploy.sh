#!/usr/bin/env bash
# Déploiement du serveur MCP EcoleDirecte sur un VPS (Docker Compose).
#
#   ./deploy.sh              configure (.env), construit, connecte EcoleDirecte, démarre
#   ./deploy.sh login        refait seulement la connexion EcoleDirecte (question de sécurité)
#   ./deploy.sh revoke       coupe l'accès de tous les connecteurs Claude (à réautoriser ensuite)
#   ./deploy.sh --no-build   comme sans option, mais sans reconstruire l'image
#   ./deploy.sh --help
set -euo pipefail

cd "$(dirname "$0")"

SERVICE="ecoledirecte-mcp"
ENV_FILE=".env"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '\033[36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31mErreur :\033[0m %s\n' "$*" >&2; exit 1; }

usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; }

# Oui par défaut : renvoie 0 sauf si la réponse commence par n/N.
confirm() {
  local answer
  read -r -p "$1 [O/n] " answer || true
  [[ ! "$answer" =~ ^[nN] ]]
}

# ── Prérequis ──────────────────────────────────────────────────

check_requirements() {
  command -v docker >/dev/null 2>&1 || die "Docker n'est pas installé (https://docs.docker.com/engine/install/)."
  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
  else
    die "Docker Compose est introuvable (plugin « docker compose » ou « docker-compose »)."
  fi
  docker info >/dev/null 2>&1 || die "Impossible de joindre le démon Docker (est-il lancé ? as-tu les droits ? essaie avec sudo)."
  [[ -t 0 ]] || die "Ce script est interactif : lance-le dans un terminal."
}

# ── Configuration (.env) ───────────────────────────────────────

# Valeur entre guillemets doubles pour le .env de Docker Compose : \ " et $ échappés.
env_quote() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//\$/\\\$}
  printf '"%s"' "$value"
}

read_secret() {
  local prompt=$1 value
  read -r -s -p "$prompt" value || true
  printf '\n' >&2
  printf '%s' "$value"
}

generate_password() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 24 | tr -d '\n'
  else
    head -c 24 /dev/urandom | base64 | tr -d '\n'
  fi
}

current_env_value() {
  # Valeur brute (sans guillemets) d'une clé du .env, pour l'affichage seulement.
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed 's/^"\(.*\)"$/\1/'
}

configure_env() {
  if [[ -f "$ENV_FILE" ]]; then
    info "Configuration existante : PUBLIC_URL=$(current_env_value PUBLIC_URL), compte EcoleDirecte : $(current_env_value ECOLEDIRECTE_IDENTIFIANT)"
    if confirm "La garder ?"; then
      return
    fi
  fi

  bold "Configuration du serveur"

  local public_url
  while :; do
    read -r -p "URL publique HTTPS (ex. https://ecoledirecte.mondomaine.fr) : " public_url
    public_url=${public_url%/}
    [[ "$public_url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] && break
    warn "Il faut une URL en https:// sans chemin (ton reverse proxy doit la servir en HTTPS)."
  done

  local admin_password generated=""
  while :; do
    admin_password=$(read_secret "Mot de passe admin du connecteur (Entrée = en générer un) : ")
    if [[ -z "$admin_password" ]]; then
      admin_password=$(generate_password)
      generated=1
      break
    fi
    if (( ${#admin_password} < 12 )); then
      warn "12 caractères minimum."
      continue
    fi
    [[ "$(read_secret "Confirme le mot de passe : ")" == "$admin_password" ]] && break
    warn "Les deux saisies ne correspondent pas."
  done

  local identifiant motdepasse
  while :; do
    read -r -p "Identifiant EcoleDirecte de l'élève : " identifiant
    [[ -n "$identifiant" ]] && break
  done
  while :; do
    motdepasse=$(read_secret "Mot de passe EcoleDirecte de l'élève : ")
    [[ -n "$motdepasse" ]] && break
  done

  for value in "$public_url" "$admin_password" "$identifiant" "$motdepasse"; do
    [[ "$value" != *$'\n'* ]] || die "Les valeurs ne peuvent pas contenir de retour à la ligne."
  done

  (
    umask 077
    {
      echo "# Généré par deploy.sh — garde ce fichier privé (chmod 600)."
      echo "PUBLIC_URL=$(env_quote "$public_url")"
      echo "ADMIN_PASSWORD=$(env_quote "$admin_password")"
      echo "ECOLEDIRECTE_IDENTIFIANT=$(env_quote "$identifiant")"
      echo "ECOLEDIRECTE_MOTDEPASSE=$(env_quote "$motdepasse")"
    } > "$ENV_FILE.tmp"
    mv "$ENV_FILE.tmp" "$ENV_FILE"
  )
  chmod 600 "$ENV_FILE"
  info "Configuration écrite dans $ENV_FILE (600)."

  if [[ -n "$generated" ]]; then
    bold "Mot de passe admin généré (note-le, il sera demandé dans Claude.ai) :"
    printf '\n    %s\n\n' "$admin_password"
  fi
}

# ── Docker ─────────────────────────────────────────────────────

build_image() {
  info "Construction de l'image…"
  "${COMPOSE[@]}" build
}

stop_server() {
  # Le serveur et la connexion interactive partagent la session : on évite qu'ils tournent en même temps.
  if [[ -n "$("${COMPOSE[@]}" ps -q "$SERVICE" 2>/dev/null)" ]]; then
    info "Arrêt du serveur en cours d'exécution…"
    "${COMPOSE[@]}" stop "$SERVICE" >/dev/null
  fi
}

login_ecoledirecte() {
  bold "Connexion à EcoleDirecte"
  echo "Si EcoleDirecte pose une question de sécurité, elle va s'afficher ici."
  local args=(node dist/login.js)
  [[ "${1:-}" == "--force" ]] && args+=(--force)
  if "${COMPOSE[@]}" run --rm "$SERVICE" "${args[@]}"; then
    return 0
  fi
  warn "La connexion EcoleDirecte n'a pas abouti."
  echo "Tu peux relancer « ./deploy.sh login », ou démarrer quand même et te connecter depuis Claude"
  echo "(« Connecte-toi à EcoleDirecte », outils login / submit_doubleauth)."
  confirm "Démarrer le serveur quand même ?" || exit 1
}

start_server() {
  info "Démarrage du serveur…"
  "${COMPOSE[@]}" up -d "$SERVICE"

  local container status="" i
  container=$("${COMPOSE[@]}" ps -q "$SERVICE")
  for i in $(seq 1 30); do
    status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container" 2>/dev/null || echo "?")
    [[ "$status" == "healthy" ]] && break
    if [[ "$status" == "exited" || "$status" == "dead" ]]; then
      "${COMPOSE[@]}" logs --tail 30 "$SERVICE" >&2 || true
      die "Le serveur s'est arrêté (logs ci-dessus)."
    fi
    sleep 2
  done
  if [[ "$status" != "healthy" ]]; then
    "${COMPOSE[@]}" logs --tail 30 "$SERVICE" >&2 || true
    die "Le serveur n'est pas devenu healthy en 60 s (logs ci-dessus)."
  fi
  info "Serveur démarré (healthy)."
}

summary() {
  local public_url
  public_url=$(current_env_value PUBLIC_URL)
  echo
  bold "C'est prêt."
  echo "  1. Ton reverse proxy doit relayer ${public_url} vers 127.0.0.1:3000 (voir README)."
  echo "  2. Claude.ai → Paramètres → Connecteurs → Ajouter un connecteur personnalisé :"
  echo "       ${public_url}/mcp"
  echo "  3. Sur la page « Autoriser l'accès à EcoleDirecte », saisis ADMIN_PASSWORD."
  echo
  echo "Logs : ${COMPOSE[*]} logs -f ${SERVICE}    Reconnexion EcoleDirecte : ./deploy.sh login"
}

# ── Main ───────────────────────────────────────────────────────

main() {
  local mode="deploy" build=1 arg
  for arg in "$@"; do
    case "$arg" in
      login) mode="login" ;;
      revoke) mode="revoke" ;;
      --no-build) build="" ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; die "Option inconnue : $arg" ;;
    esac
  done

  check_requirements

  if [[ "$mode" == "revoke" ]]; then
    [[ -f "$ENV_FILE" ]] || die "Pas de $ENV_FILE : lance d'abord ./deploy.sh"
    confirm "Couper l'accès de tous les connecteurs Claude ?" || exit 1
    stop_server
    "${COMPOSE[@]}" run --rm -T "$SERVICE" node dist/revoke.js
    start_server
    echo "Dans Claude.ai, reconnecte le connecteur : la page d'autorisation redemandera ADMIN_PASSWORD."
    return
  fi

  if [[ "$mode" == "login" ]]; then
    [[ -f "$ENV_FILE" ]] || die "Pas de $ENV_FILE : lance d'abord ./deploy.sh"
    stop_server
    login_ecoledirecte --force
    start_server
    return
  fi

  configure_env
  [[ -n "$build" ]] && build_image
  stop_server
  login_ecoledirecte
  start_server
  summary
}

main "$@"
