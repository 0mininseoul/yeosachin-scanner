#!/usr/bin/env bash
set -euo pipefail

readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/capacity-identity-epoch/exclusion-supervisor.sh"
original_args=("$@")

# Split-capacity Cloud Run deployment. The runtime manifest is the sole
# non-secret environment source; build inputs and runtime secrets are supplied
# through separate, externally-resolved files/Secret Manager references.
readonly DEFAULT_LOCATION="asia-northeast3"
readonly SUPABASE_SECRET_ID="ai-baram-v2-supabase-service-role"
readonly IMAGE_SIGNING_SECRET_ID="ai-baram-v2-image-proxy-signing"
readonly R2_ACCESS_KEY_ID_SECRET_ID="ai-baram-v2-r2-writer-access-key-id"
readonly R2_SECRET_ACCESS_KEY_SECRET_ID="ai-baram-v2-r2-writer-secret-access-key"
readonly RESULT_IMAGE_OBJECT_HMAC_SECRET_ID="ai-baram-v2-result-image-object-hmac"
readonly PREFLIGHT_IDENTITY_HMAC_SECRET_ID="ai-baram-v2-preflight-identity-hmac"
readonly AMPLITUDE_INGESTION_SECRET_ID="yeosachin-amplitude-ingestion-key"
readonly MONOGPT_SECRET_ID="analysis-monogpt-openrouter"
readonly GENDER_ROUTING_HMAC_SECRET_ID="ai-baram-v2-gender-routing-hmac"
readonly APIFY_SLOTS=(primary secondary tertiary quaternary quinary senary septenary octonary nonary tenth)
readonly PREFLIGHT_APIFY_API_TOKEN_SLOTS_VALUE="primary,tertiary,quaternary,quinary,senary,septenary,octonary,nonary,tenth"
readonly PREFLIGHT_INITIAL_PREDEPLOY_OLD_SOURCE_SHA="3b28e55c8877276557f8a5a218fb2b966376d889"
readonly PAID_INITIAL_PREDEPLOY_OLD_SOURCE_SHA="3b28e55c8877276557f8a5a218fb2b966376d889"
# Keep the split-capacity deployment provenance key identical to the existing
# V2 release-readiness contract.  A single source-of-truth label prevents an
# operator from mistaking a capacity wrapper SHA for the reviewed V2 source SHA.
readonly PROVENANCE_LABEL_KEY="analysis-v2-source-commit"
# A PAUSED Cloud Tasks queue still accepts createTask, and the serving preflight
# recovery endpoint enqueues with the OLD caller identity.  The recovery
# scheduler must therefore have been paused for longer than the deployed Cloud
# Run request timeout (600s) plus grace before an empty queue proves anything.
readonly PREFLIGHT_RECOVERY_QUIESCENCE_SECONDS=660
readonly PUBLIC_READINESS_SCHEMA_VERSION="analysis-public-freeze-readiness-v3"
readonly PREFLIGHT_PRODUCER_CONFIG_FINGERPRINT_VERSION="preflight-producer-config-v1"
readonly PAID_PRODUCER_CONFIG_FINGERPRINT_VERSION="paid-producer-config-v1"

mode="check"
mode_was_explicit="false"
reconcile_iam="false"
reconcile_jobs="false"
allow_bootstrap_initial_transition="false"
allow_initial_identity_roll_forward="false"
role="${ANALYSIS_CAPACITY_ROLE:-}"

usage() {
  cat <<'EOF'
Usage: scripts/deploy-analysis-capacity-workers.sh --role=preflight|paid [--dry-run | --check | --apply] [--reconcile-iam] [--reconcile-jobs] [--allow-bootstrap-initial-transition] [--allow-initial-identity-roll-forward]

Deploys one private split-capacity Cloud Run worker from the shared source
tree. Existing queue names remain analysis-preflight and analysis-v2-pipeline.
The external runtime and build manifests must be strict JSON objects and are
the only non-secret environment inputs. Runtime credentials are always pinned
numeric Secret Manager references; plaintext credentials are rejected.

Required inputs:
  ANALYSIS_CAPACITY_ENV_VARS_FILE
    Non-empty external strict JSON runtime manifest.
  ANALYSIS_V2_WORKER_BUILD_ENV_VARS_FILE
    Non-empty external strict JSON build manifest containing exactly the two
    public Supabase inputs NEXT_PUBLIC_SUPABASE_URL and
    NEXT_PUBLIC_SUPABASE_ANON_KEY.
  ANALYSIS_V2_WORKER_BUILD_SERVICE_ACCOUNT
    Existing dedicated Cloud Build service account.
  ANALYSIS_V2_SUPABASE_SERVICE_ROLE_SECRET_VERSION
  ANALYSIS_V2_APIFY_API_TOKEN_SECRET_VERSION
  ANALYSIS_V2_IMAGE_PROXY_SIGNING_SECRET_VERSION
  ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET_VERSION
  ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET_VERSION

Paid Amplitude ingestion:
  ANALYSIS_CAPACITY_AMPLITUDE_API_KEY_SECRET_VERSION pins an exact numeric
  Secret Manager version. The canonical production paid worker defaults to 1.

MonoGPT routing:
  Set ANALYSIS_GEMINI_PROVIDER=monogpt in the role's runtime manifest and
  supply ANALYSIS_CAPACITY_MONOGPT_SECRET_VERSION as an exact numeric version
  of the analysis-monogpt-openrouter Secret Manager secret.

Paid result-image retention (optional):
  Set ANALYSIS_V2_RESULT_IMAGES_ENABLED=true in the paid runtime manifest with
  ANALYSIS_V2_RESULT_IMAGE_R2_ENDPOINT and ANALYSIS_V2_RESULT_IMAGE_R2_BUCKET.
  Supply these exact numeric Secret Manager versions outside the manifest:
    ANALYSIS_V2_RESULT_IMAGE_R2_ACCESS_KEY_ID_SECRET_VERSION
    ANALYSIS_V2_RESULT_IMAGE_R2_SECRET_ACCESS_KEY_SECRET_VERSION
    ANALYSIS_V2_RESULT_IMAGE_OBJECT_HMAC_SECRET_VERSION
  An ordinary apply preserves the exact serving configuration once enabled.

Active-stage legacy freeze observations (these are read from the resources,
not accepted from the matching *_CONFIRMED booleans):
  ANALYSIS_CAPACITY_LEGACY_QUEUE_PROJECT, _LOCATION, _QUEUE
  ANALYSIS_CAPACITY_LEGACY_TARGET_URL
  ANALYSIS_CAPACITY_PUBLIC_FREEZE_READINESS_URL
  ANALYSIS_CAPACITY_LEGACY_TARGET_RESOURCE

Modes:
  --dry-run  Print the executable source/build/secret deployment plan only.
  --check    Verify the observed canonical URL/traffic revision, manifest,
             env gates, scaling, runtime, exact pinned secret refs, and
             private IAM without mutating resources. (Default.)
  --apply    Deploy and then run the exact same full verification.
  --reconcile-iam is valid only with an explicit --apply and replaces only the
             roles/run.invoker binding; unrelated service IAM bindings remain.
  --reconcile-jobs is valid only with an explicit --apply and permits replacing
             reviewed preflight recovery scheduler drift.
  --allow-bootstrap-initial-transition is valid only with an explicit --apply
             when an existing exact serving bootstrap service is promoted to
             initial; only the known activation gate values may transition.
  --allow-initial-identity-roll-forward is preflight-only and valid only with an
             explicit --apply plus --reconcile-iam when an existing serving
             initial preflight service must adopt rotated task caller, enqueuer,
             and runtime identities. Paid is refused outright: public readiness
             v2 publishes both role producer fingerprints and ordinary paid
             apply is gated by the paid fingerprint. This exceptional transition
             remains preflight-only because only it was reviewed/authorized and
             the production audit found no paid identity rotation need. It
             requires target and observed stage initial,
             an exact externally supplied prior identity/source assertion set,
             the exact PAUSED and observably empty full target queue resource,
             pairwise-distinct desired workload identities across both roles,
             an existing invoker binding holding exactly the asserted prior task
             caller and the current maintenance caller, and the complete
             published Vercel evidence chain (READY production deployment SHA,
             exact alias/origin binding, next-deploy env metadata, and active
             producer fingerprint). The allowance is predeploy-only: the staged
             revision and the promoted revision are verified exactly.

Initial identity roll-forward assertions (rejected without that flag):
  ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_TASK_SERVICE_ACCOUNT_EMAIL
  ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_ENQUEUER_SERVICE_ACCOUNT_EMAIL
    The exact prior enqueuer identity, or the literal absent when the observed
    service carries no enqueuer environment value at all.
  ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_RUNTIME_SERVICE_ACCOUNT_EMAIL
  ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_SOURCE_SHA

Stage contract:
  bootstrap: all admission/worker gates false; private build/runtime/IAM only.
  initial:   role gates and admission true; preflight max 32, paid max 8.
  expanded:  role gates and admission true; preflight max 64, paid max 16,
             and ANALYSIS_CAPACITY_EXPANSION_CANARY=true.
EOF
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

log() {
  printf '%s\n' "$*"
}

print_command() {
  printf '[dry-run]'
  printf ' %q' "$@"
  printf '\n'
}

while (($# > 0)); do
  case "$1" in
    --role=preflight|--role=paid)
      role="${1#--role=}"
      ;;
    --dry-run|--check|--apply)
      [[ "$mode_was_explicit" == "false" ]] \
        || die "choose exactly one of --dry-run, --check, or --apply"
      mode="${1#--}"
      mode_was_explicit="true"
      ;;
    --reconcile-iam)
      reconcile_iam="true"
      ;;
    --reconcile-jobs)
      reconcile_jobs="true"
      ;;
    --allow-bootstrap-initial-transition)
      allow_bootstrap_initial_transition="true"
      ;;
    --allow-initial-identity-roll-forward)
      allow_initial_identity_roll_forward="true"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
  shift
done

[[ "$reconcile_iam" != "true" || ("$mode" == "apply" && "$mode_was_explicit" == "true") ]] \
  || die "--reconcile-iam requires explicit --apply"
[[ "$reconcile_jobs" != "true" || ("$mode" == "apply" && "$mode_was_explicit" == "true") ]] \
  || die "--reconcile-jobs requires explicit --apply"
[[ "$allow_bootstrap_initial_transition" != "true" \
   || ("$mode" == "apply" && "$mode_was_explicit" == "true") ]] \
  || die "--allow-bootstrap-initial-transition requires explicit --apply"
[[ "$allow_initial_identity_roll_forward" != "true" \
   || ("$mode" == "apply" && "$mode_was_explicit" == "true") ]] \
  || die "--allow-initial-identity-roll-forward requires explicit --apply"
[[ "$allow_initial_identity_roll_forward" != "true" || "$reconcile_iam" == "true" ]] \
  || die "--allow-initial-identity-roll-forward requires --reconcile-iam"
[[ "$allow_initial_identity_roll_forward" != "true" \
   || "$allow_bootstrap_initial_transition" != "true" ]] \
  || die "--allow-initial-identity-roll-forward cannot combine with --allow-bootstrap-initial-transition"
[[ "$role" == "preflight" || "$role" == "paid" ]] \
  || die "--role=preflight or --role=paid is required"
[[ "${ANALYSIS_WORKLOAD_ROLE:-}" == "$role" ]] \
  || die "ANALYSIS_WORKLOAD_ROLE must equal --role"
# The active public runtime publishes a producer-configuration fingerprint for
# both role contracts.  The exceptional identity roll-forward remains
# preflight-only: paid identity rotation is refused here rather than accepted
# on a path that was not explicitly reviewed for that transition.
[[ "$allow_initial_identity_roll_forward" != "true" || "$role" == "preflight" ]] \
  || die "--allow-initial-identity-roll-forward is valid only for --role=preflight; paid identity rotation has no approved exceptional transition path"

stage="${ANALYSIS_CAPACITY_STAGE:-initial}"
expansion_canary="${ANALYSIS_CAPACITY_EXPANSION_CANARY:-false}"
[[ "$stage" == "bootstrap" || "$stage" == "initial" || "$stage" == "expanded" ]] \
  || die "ANALYSIS_CAPACITY_STAGE must be bootstrap, initial, or expanded"
[[ "$expansion_canary" == "true" || "$expansion_canary" == "false" ]] \
  || die "ANALYSIS_CAPACITY_EXPANSION_CANARY must be true or false"
if [[ "$stage" == "expanded" && "$expansion_canary" != "true" ]]; then
  die "expanded capacity requires ANALYSIS_CAPACITY_EXPANSION_CANARY=true"
fi
if [[ "$stage" != "expanded" && "$expansion_canary" == "true" ]]; then
  die "ANALYSIS_CAPACITY_EXPANSION_CANARY=true is valid only for expanded capacity"
fi
if [[ "$allow_bootstrap_initial_transition" == "true" && "$stage" != "initial" ]]; then
  die "--allow-bootstrap-initial-transition requires target stage=initial"
fi
if [[ "$allow_initial_identity_roll_forward" == "true" && "$stage" != "initial" ]]; then
  die "--allow-initial-identity-roll-forward requires target stage=initial"
fi

legacy_freeze_mode="${ANALYSIS_CAPACITY_LEGACY_FREEZE_MODE:-bootstrap}"
legacy_producers_frozen="${ANALYSIS_CAPACITY_LEGACY_PRODUCERS_FROZEN:-false}"
legacy_tasks_drained="${ANALYSIS_CAPACITY_LEGACY_TASKS_DRAINED:-false}"
legacy_targets_blocked="${ANALYSIS_CAPACITY_LEGACY_TARGETS_BLOCKED:-false}"
legacy_queue_pause_confirmed="${ANALYSIS_CAPACITY_LEGACY_QUEUE_PAUSE_CONFIRMED:-false}"
public_freeze_enabled="${ANALYSIS_CAPACITY_PUBLIC_FREEZE_ENABLED:-false}"
if [[ "$stage" != "bootstrap" ]]; then
  [[ "$legacy_freeze_mode" == "drain-and-block" ]] \
    || die "active capacity stages require ANALYSIS_CAPACITY_LEGACY_FREEZE_MODE=drain-and-block"
  [[ "$legacy_producers_frozen" == "true" ]] \
    || die "active capacity stages require legacy producers to be frozen"
  [[ "$legacy_tasks_drained" == "true" ]] \
    || die "active capacity stages require old-target tasks to be drained"
  [[ "$legacy_targets_blocked" == "true" ]] \
    || die "active capacity stages require old invocation targets to be blocked"
  [[ "$legacy_queue_pause_confirmed" == "true" ]] \
    || die "active capacity stages require old queue pause/target freeze confirmation"
  [[ "$public_freeze_enabled" == "true" ]] \
    || die "active capacity stages require ANALYSIS_CAPACITY_PUBLIC_FREEZE_ENABLED=true"
fi

if [[ "$role" == "preflight" ]]; then
  prefix="PREFLIGHT_TASKS"
  runtime_var="PREFLIGHT_TASKS_RUNTIME_SERVICE_ACCOUNT_EMAIL"
  maintenance_var="PREFLIGHT_TASKS_MAINTENANCE_SERVICE_ACCOUNT_EMAIL"
  maintenance_audience_var="PREFLIGHT_TASKS_MAINTENANCE_OIDC_AUDIENCE"
  recovery_gate_var="PREFLIGHT_TASKS_RECOVERY_ENABLED"
  path="/api/analysis/preflight/worker"
  max_instances=32
  required_gates=(PREFLIGHT_TASKS_ENABLED)
  [[ "$stage" == "expanded" ]] && max_instances=64
else
  prefix="ANALYSIS_V2_TASKS"
  runtime_var="ANALYSIS_V2_WORKER_RUNTIME_SERVICE_ACCOUNT_EMAIL"
  maintenance_var="ANALYSIS_V2_MAINTENANCE_SERVICE_ACCOUNT_EMAIL"
  maintenance_audience_var="ANALYSIS_V2_MAINTENANCE_OIDC_AUDIENCE"
  recovery_gate_var="ANALYSIS_V2_RECOVERY_ENABLED"
  path="/api/analysis/v2/worker"
  max_instances=8
  required_gates=(ANALYSIS_V2_TASKS_ENABLED ANALYSIS_V2_WORKER_ENABLED)
  [[ "$stage" == "expanded" ]] && max_instances=16
fi

project_var="${prefix}_PROJECT"
location_var="${prefix}_LOCATION"
region_var="${prefix}_CLOUD_RUN_REGION"
service_var="${prefix}_CLOUD_RUN_SERVICE"
queue_var="${prefix}_QUEUE"
target_var="${prefix}_TARGET_URL"
audience_var="${prefix}_OIDC_AUDIENCE"
task_sa_var="${prefix}_SERVICE_ACCOUNT_EMAIL"
enqueuer_var="${prefix}_ENQUEUER_SERVICE_ACCOUNT_EMAIL"

project="${!project_var:-}"
location="${!location_var:-}"
region="${!region_var:-}"
service="${!service_var:-}"
queue="${!queue_var:-}"
target="${!target_var:-}"
audience="${!audience_var:-}"
task_sa="${!task_sa_var:-}"
enqueuer="${!enqueuer_var:-}"
runtime="${!runtime_var:-}"
maintenance="${!maintenance_var:-}"
maintenance_audience="${!maintenance_audience_var:-}"
recovery_enabled="${!recovery_gate_var:-}"
source_dir="${ANALYSIS_CAPACITY_SOURCE_DIR:-.}"
env_file="${ANALYSIS_CAPACITY_ENV_VARS_FILE:-}"
build_env_file="${ANALYSIS_V2_WORKER_BUILD_ENV_VARS_FILE:-}"
build_service_account="${ANALYSIS_V2_WORKER_BUILD_SERVICE_ACCOUNT:-}"
deploy_lock_bucket="${ANALYSIS_CAPACITY_DEPLOY_LOCK_BUCKET:-}"
legacy_queue_project="${ANALYSIS_CAPACITY_LEGACY_QUEUE_PROJECT:-}"
legacy_queue_location="${ANALYSIS_CAPACITY_LEGACY_QUEUE_LOCATION:-}"
legacy_queue="${ANALYSIS_CAPACITY_LEGACY_QUEUE:-}"
legacy_target_url="${ANALYSIS_CAPACITY_LEGACY_TARGET_URL:-}"
legacy_target_resource="${ANALYSIS_CAPACITY_LEGACY_TARGET_RESOURCE:-}"
public_freeze_readiness_url="${ANALYSIS_CAPACITY_PUBLIC_FREEZE_READINESS_URL:-}"
preflight_runtime_fingerprint_verified="false"
paid_runtime_fingerprint_verified="false"
# Prior-state assertions for the initial-stage identity roll-forward. They are
# always externally supplied; no prior production identity is ever compiled in.
old_task_sa="${ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_TASK_SERVICE_ACCOUNT_EMAIL:-}"
old_enqueuer="${ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_ENQUEUER_SERVICE_ACCOUNT_EMAIL:-}"
old_runtime="${ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_RUNTIME_SERVICE_ACCOUNT_EMAIL:-}"
old_source_sha_assertion="${ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_OLD_SOURCE_SHA:-}"
old_recovery_pause_epoch="${ANALYSIS_CAPACITY_INITIAL_ROLL_FORWARD_PREFLIGHT_RECOVERY_PAUSE_EPOCH:-}"
# Snapshot of the prior state this run owns, captured once and re-proven at the
# final mutation barrier immediately before the single IAM write.
initial_identity_resource_version=""
initial_identity_generation=""
initial_identity_traffic_projection=""
# Resolved and validated before any gcloud invocation so neither value can reach
# a gcloud positional or flag unchecked.
recovery_scheduler_job=""
recovery_scheduler_location=""
# Prior-state assertions only mean something under the explicit exceptional
# flag.  Supplying one without it is an operator error, not an inert value.
if [[ "$allow_initial_identity_roll_forward" != "true" ]]; then
  [[ -z "$old_task_sa" && -z "$old_enqueuer" && -z "$old_runtime" \
     && -z "$old_source_sha_assertion" && -z "$old_recovery_pause_epoch" ]] \
    || die "initial identity roll-forward assertions require --allow-initial-identity-roll-forward"
fi

[[ -n "$project" && -n "$location" && -n "$region" && -n "$service" \
   && -n "$queue" && -n "$target" && -n "$audience" && -n "$task_sa" \
   && -n "$enqueuer" && -n "$runtime" ]] \
  || die "role-prefixed project, location, region, queue, service, target, audience, task, enqueuer, and runtime are required"
worker_cpu="${ANALYSIS_CAPACITY_WORKER_CPU:-2}"
worker_memory="${ANALYSIS_CAPACITY_WORKER_MEMORY:-2Gi}"
[[ -n "$env_file" ]] || die "ANALYSIS_CAPACITY_ENV_VARS_FILE must be a non-empty manifest path"
[[ -n "$build_env_file" ]] \
  || die "ANALYSIS_V2_WORKER_BUILD_ENV_VARS_FILE must be a non-empty manifest path"
[[ -n "$build_service_account" ]] \
  || die "ANALYSIS_V2_WORKER_BUILD_SERVICE_ACCOUNT is required"
[[ -n "$deploy_lock_bucket" ]] \
  || die "ANALYSIS_CAPACITY_DEPLOY_LOCK_BUCKET is required"
[[ "$worker_cpu" =~ ^(1|2|4)$ ]] \
  || die "ANALYSIS_CAPACITY_WORKER_CPU must be 1, 2, or 4"
[[ "$worker_memory" =~ ^[1-9][0-9]*(Mi|Gi)$ ]] \
  || die "ANALYSIS_CAPACITY_WORKER_MEMORY must use Mi or Gi units"

[[ "$project" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || die "invalid project"
[[ "$location" == "$DEFAULT_LOCATION" ]] || die "location must be $DEFAULT_LOCATION"
[[ "$region" == "$DEFAULT_LOCATION" ]] || die "Cloud Run region must be $DEFAULT_LOCATION"
[[ "$queue" =~ ^[A-Za-z0-9-]{1,100}$ ]] || die "invalid queue"
[[ "$service" =~ ^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$ ]] || die "invalid Cloud Run service"
[[ "$service" == *"$role"* ]] || die "Cloud Run service must contain its workload role"
service_account_pattern='^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$'
[[ "$task_sa" =~ $service_account_pattern ]] || die "invalid task service account"
[[ "$enqueuer" =~ $service_account_pattern ]] || die "invalid enqueuer service account"
[[ "$runtime" =~ $service_account_pattern ]] || die "invalid runtime service account"
[[ -n "$maintenance" ]] || die "$maintenance_var is required for the $role worker"
[[ "$maintenance" =~ $service_account_pattern ]] || die "invalid maintenance service account"
[[ "$build_service_account" =~ $service_account_pattern ]] \
  || die "invalid build service account"
[[ "$task_sa" != "$runtime" && "$task_sa" != "$enqueuer" && "$runtime" != "$enqueuer" ]] \
  || die "task, enqueuer, and runtime identities must be distinct"
[[ "${task_sa#*@}" == "${project}.iam.gserviceaccount.com" ]] \
  || die "task service account must belong to the task project"
[[ "${runtime#*@}" == "${project}.iam.gserviceaccount.com" ]] \
  || die "runtime service account must belong to the task project"
[[ "${build_service_account#*@}" == "${project}.iam.gserviceaccount.com" ]] \
  || die "build service account must belong to the task project"
[[ "${maintenance#*@}" == "${project}.iam.gserviceaccount.com" ]] \
  || die "maintenance service account must belong to the task project"
[[ "$maintenance" != "$task_sa" && "$maintenance" != "$enqueuer" \
   && "$maintenance" != "$runtime" && "$maintenance" != "$build_service_account" ]] \
  || die "$role maintenance identity must be distinct from task, enqueuer, runtime, and build identities"
[[ "$target" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?${path}$ ]] \
  || die "target URL must be the exact HTTPS $path endpoint"
origin="${target%$path}"
[[ "$audience" == "$origin" || "$audience" == "$origin/" ]] \
  || die "OIDC audience must be the target origin"
[[ -n "$maintenance_audience" ]] || die "$maintenance_audience_var is required for the $role worker"
[[ "$maintenance_audience" == "$origin" || "$maintenance_audience" == "$origin/" ]] \
  || die "$maintenance_audience_var must equal the target origin"
[[ "$recovery_enabled" == "true" || "$recovery_enabled" == "false" ]] \
  || die "$recovery_gate_var must be explicitly true or false"
if [[ "$stage" == "bootstrap" ]]; then
  [[ "$recovery_enabled" == "false" ]] \
    || die "$recovery_gate_var must be false during bootstrap"
else
  [[ "$recovery_enabled" == "true" ]] \
    || die "$recovery_gate_var must be true after bootstrap"
fi

if [[ "$stage" != "bootstrap" ]]; then
  [[ -n "$legacy_queue_project" && -n "$legacy_queue_location" && -n "$legacy_queue" \
     && -n "$legacy_target_url" && -n "$legacy_target_resource" \
     && -n "$public_freeze_readiness_url" ]] \
    || die "active capacity stages require exact legacy queue, target, and public freeze observation identifiers"
  [[ "$legacy_queue_project" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] \
    || die "ANALYSIS_CAPACITY_LEGACY_QUEUE_PROJECT is invalid"
  [[ "$legacy_queue_location" =~ ^[a-z]+-[a-z]+[0-9]$ ]] \
    || die "ANALYSIS_CAPACITY_LEGACY_QUEUE_LOCATION is invalid"
  [[ "$legacy_queue" =~ ^[A-Za-z0-9-]{1,100}$ ]] \
    || die "ANALYSIS_CAPACITY_LEGACY_QUEUE is invalid"
  [[ "$legacy_target_url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/api/analysis/(start|step|run)$ ]] \
    || die "ANALYSIS_CAPACITY_LEGACY_TARGET_URL must be one exact public V1 route"
  [[ "$public_freeze_readiness_url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/api/analysis/capacity/readiness$ ]] \
    || die "ANALYSIS_CAPACITY_PUBLIC_FREEZE_READINESS_URL must be the exact read-only freeze endpoint"
  [[ -n "$legacy_target_resource" && ${#legacy_target_resource} -le 256 \
     && "$legacy_target_resource" != *[!A-Za-z0-9._:/@-]* ]] \
    || die "ANALYSIS_CAPACITY_LEGACY_TARGET_RESOURCE is invalid"
  legacy_public_origin="${legacy_target_url%%/api/analysis/*}"
  readiness_public_origin="${public_freeze_readiness_url%%/api/analysis/*}"
  [[ -n "$legacy_public_origin" && "$legacy_public_origin" == "$readiness_public_origin" ]] \
    || die "public readiness and legacy V1 target URLs must share the exact same origin"
fi

other_prefix="PREFLIGHT_TASKS"
[[ "$role" == "preflight" ]] && other_prefix="ANALYSIS_V2_TASKS"
other_path="/api/analysis/v2/worker"
[[ "$role" == "paid" ]] && other_path="/api/analysis/preflight/worker"
other_target_var="${other_prefix}_TARGET_URL"
other_audience_var="${other_prefix}_OIDC_AUDIENCE"
other_queue_var="${other_prefix}_QUEUE"
other_service_var="${other_prefix}_CLOUD_RUN_SERVICE"
other_task_var="${other_prefix}_SERVICE_ACCOUNT_EMAIL"
other_enqueuer_var="${other_prefix}_ENQUEUER_SERVICE_ACCOUNT_EMAIL"
other_runtime_var="PREFLIGHT_TASKS_RUNTIME_SERVICE_ACCOUNT_EMAIL"
[[ "$role" == "preflight" ]] && other_runtime_var="ANALYSIS_V2_WORKER_RUNTIME_SERVICE_ACCOUNT_EMAIL"
other_maintenance_var="PREFLIGHT_TASKS_MAINTENANCE_SERVICE_ACCOUNT_EMAIL"
[[ "$role" == "preflight" ]] && other_maintenance_var="ANALYSIS_V2_MAINTENANCE_SERVICE_ACCOUNT_EMAIL"
other_maintenance="${!other_maintenance_var:-}"
other_target="${!other_target_var:-}"
other_audience="${!other_audience_var:-}"
other_queue="${!other_queue_var:-}"
other_service="${!other_service_var:-}"
other_task="${!other_task_var:-}"
other_enqueuer="${!other_enqueuer_var:-}"
other_runtime="${!other_runtime_var:-}"
[[ -n "$other_target" && -n "$other_audience" && -n "$other_queue" && -n "$other_service" \
   && -n "$other_task" && -n "$other_enqueuer" && -n "$other_runtime" ]] \
  || die "the other workload target, audience, queue, service, and identities are required"
[[ "$queue" != "$other_queue" ]] || die "preflight and paid queue names must be distinct"
[[ "$service" != "$other_service" ]] || die "preflight and paid Cloud Run service names must be distinct"
[[ "${origin%/}" != "${other_target%$other_path}" ]] \
  || die "preflight and paid target origins must be distinct"
[[ "${audience%/}" != "${other_audience%/}" ]] \
  || die "preflight and paid OIDC audiences must be distinct"
[[ -n "$other_maintenance" ]] || die "the other workload maintenance identity is required"
# The other-role tuple is trusted by the global distinctness proof below, so it
# gets the same syntactic and project-ownership rules as the active role.  There
# is deliberately no enqueuer project rule, matching the active-role contract.
other_project_var="${other_prefix}_PROJECT"
other_project="${!other_project_var:-}"
[[ "$other_project" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] \
  || die "the other workload project is required"
[[ "$other_task" =~ $service_account_pattern ]] \
  || die "invalid other workload task service account"
[[ "$other_enqueuer" =~ $service_account_pattern ]] \
  || die "invalid other workload enqueuer service account"
[[ "$other_runtime" =~ $service_account_pattern ]] \
  || die "invalid other workload runtime service account"
[[ "$other_maintenance" =~ $service_account_pattern ]] \
  || die "invalid other workload maintenance service account"
[[ "${other_task#*@}" == "${other_project}.iam.gserviceaccount.com" ]] \
  || die "other workload task service account must belong to the other workload project"
[[ "${other_runtime#*@}" == "${other_project}.iam.gserviceaccount.com" ]] \
  || die "other workload runtime service account must belong to the other workload project"
[[ "${other_maintenance#*@}" == "${other_project}.iam.gserviceaccount.com" ]] \
  || die "other workload maintenance service account must belong to the other workload project"
# Global distinctness spans all eight desired workload identities of both roles.
# A maintenance identity that aliases any caller, enqueuer, or runtime identity
# would silently widen one role's invoker reach into the other role's service.
identity_values=(
  "$task_sa" "$enqueuer" "$runtime" "$maintenance"
  "$other_task" "$other_enqueuer" "$other_runtime" "$other_maintenance"
)
for ((identity_index = 0; identity_index < ${#identity_values[@]}; identity_index += 1)); do
  for ((other_identity_index = identity_index + 1; other_identity_index < ${#identity_values[@]}; other_identity_index += 1)); do
    [[ "${identity_values[$identity_index]}" != "${identity_values[$other_identity_index]}" ]] \
      || die "all preflight/paid task, enqueuer, runtime, and maintenance identities must be distinct"
  done
done
# The dedicated build identity is a separate reviewed principal; it must never
# double as any workload identity of either role.
for desired_identity in "${identity_values[@]}"; do
  [[ "$build_service_account" != "$desired_identity" ]] \
    || die "build service account must be distinct from every desired workload identity"
done

command -v jq >/dev/null 2>&1 || die "jq is required before parsing strict JSON manifests"
[[ -d "$source_dir" ]] || die "ANALYSIS_CAPACITY_SOURCE_DIR does not exist"
[[ -f "$source_dir/package.json" ]] || die "ANALYSIS_CAPACITY_SOURCE_DIR must contain package.json"
[[ -f "$env_file" ]] || die "ANALYSIS_CAPACITY_ENV_VARS_FILE does not exist"
[[ -s "$env_file" ]] || die "ANALYSIS_CAPACITY_ENV_VARS_FILE must not be empty"
[[ -f "$build_env_file" ]] || die "ANALYSIS_V2_WORKER_BUILD_ENV_VARS_FILE does not exist"
[[ -s "$build_env_file" ]] || die "ANALYSIS_V2_WORKER_BUILD_ENV_VARS_FILE must not be empty"

manifest_value() {
  local file="$1"
  local key="$2"
  jq -er --arg key "$key" \
    'if type == "object" and (.[$key] | type) == "string" then .[$key] else empty end' \
    "$file"
}

require_manifest_value() {
  local file="$1"
  local key="$2"
  local expected="$3"
  local actual
  actual="$(manifest_value "$file" "$key" 2>/dev/null || true)"
  [[ "$actual" == "$expected" ]] \
    || die "runtime manifest does not set the required $key value"
}

validate_runtime_manifest() {
  jq -e 'type == "object"' "$env_file" >/dev/null \
    || die "runtime env manifest must be a strict JSON object"
  require_manifest_value "$env_file" "$project_var" "$project"
  require_manifest_value "$env_file" "${prefix}_LOCATION" "$location"
  require_manifest_value "$env_file" "$queue_var" "$queue"
  require_manifest_value "$env_file" "$target_var" "$target"
  require_manifest_value "$env_file" "$audience_var" "$audience"
  require_manifest_value "$env_file" "$task_sa_var" "$task_sa"
  require_manifest_value "$env_file" "$maintenance_var" "$maintenance"
  require_manifest_value "$env_file" "$maintenance_audience_var" "$maintenance_audience"
  require_manifest_value "$env_file" "$recovery_gate_var" "$recovery_enabled"
  require_manifest_value "$env_file" ANALYSIS_WORKLOAD_ROLE "$role"
  require_manifest_value "$env_file" ANALYSIS_CAPACITY_STAGE "$stage"
  require_manifest_value "$env_file" ANALYSIS_CAPACITY_EXPANSION_CANARY "$expansion_canary"
  require_manifest_value "$env_file" ANALYSIS_CAPACITY_WORKER_CPU "$worker_cpu"
  require_manifest_value "$env_file" ANALYSIS_CAPACITY_WORKER_MEMORY "$worker_memory"
  require_manifest_value "$env_file" ANALYSIS_CAPACITY_PUBLIC_FREEZE_ENABLED "$public_freeze_enabled"
  # The active exact-three preflight rollout retires beta_prepare entirely;
  # only an isolated legacy-drain rehearsal may carry an explicit true value.
  require_manifest_value "$env_file" ANALYSIS_BETA_PREPARE_ENABLED false
  if [[ "$stage" == "bootstrap" ]]; then
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_FREEZE_MODE bootstrap
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_PRODUCERS_FROZEN false
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_TASKS_DRAINED false
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_TARGETS_BLOCKED false
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_QUEUE_PAUSE_CONFIRMED false
  else
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_FREEZE_MODE drain-and-block
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_PRODUCERS_FROZEN true
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_TASKS_DRAINED true
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_TARGETS_BLOCKED true
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_LEGACY_QUEUE_PAUSE_CONFIRMED true
  fi
  if [[ "$stage" == "bootstrap" ]]; then
    require_manifest_value "$env_file" ANALYSIS_PROVIDER_ADMISSION_ENABLED false
    for gate in "${required_gates[@]}"; do
      require_manifest_value "$env_file" "$gate" false
    done
    if [[ "$role" == "preflight" ]]; then
      require_manifest_value "$env_file" ANALYSIS_V2_WORKER_ENABLED false
      require_manifest_value "$env_file" ANALYSIS_V2_RECOVERY_ENABLED false
    fi
  else
    require_manifest_value "$env_file" ANALYSIS_PROVIDER_ADMISSION_ENABLED true
    require_manifest_value "$env_file" ANALYSIS_CAPACITY_PUBLIC_FREEZE_ENABLED true
    for gate in "${required_gates[@]}"; do
      require_manifest_value "$env_file" "$gate" true
    done
  fi
  while IFS= read -r key; do
    case "$key" in
      AMPLITUDE_API_KEY|NEXT_PUBLIC_AMPLITUDE_API_KEY|ANALYSIS_MONOGPT_OPENROUTER_KEY|APIFY_*_API_TOKEN|APIFY_API_TOKEN|SUPABASE_SERVICE_ROLE_KEY|IMAGE_PROXY_SIGNING_SECRET|ANALYSIS_V2_RESULT_IMAGE_R2_ACCESS_KEY_ID|ANALYSIS_V2_RESULT_IMAGE_R2_SECRET_ACCESS_KEY|ANALYSIS_V2_*_HMAC_SECRET|*_PASSWORD|*_PRIVATE_KEY|*_ACCESS_TOKEN|*_REFRESH_TOKEN|*_SECRET)
        die "runtime manifest contains a plaintext credential key: $key"
        ;;
    esac
  done < <(jq -r 'keys[]' "$env_file")
}

validate_build_manifest() {
  jq -e \
    'type == "object"
     and ((keys | sort) == ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL"])
     and (.NEXT_PUBLIC_SUPABASE_URL | type == "string" and length > 0)
     and (.NEXT_PUBLIC_SUPABASE_ANON_KEY | type == "string" and length > 0)' \
    "$build_env_file" >/dev/null \
    || die "build env manifest must be strict JSON with exactly two non-empty public Supabase values"
  jq -e '.NEXT_PUBLIC_SUPABASE_URL | test("^https://[a-z0-9]{20}\\.supabase\\.co$")' \
    "$build_env_file" >/dev/null \
    || die "build env manifest Supabase URL is not canonical HTTPS"
}

validate_runtime_manifest
validate_build_manifest

source_sha="$(git -C "$source_dir" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" \
  || die "ANALYSIS_CAPACITY_SOURCE_DIR must have a valid Git source commit"
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]] \
  || die "ANALYSIS_CAPACITY_SOURCE_DIR source provenance is invalid"
[[ -z "$(git -C "$source_dir" status --porcelain --untracked-files=all)" ]] \
  || die "ANALYSIS_CAPACITY_SOURCE_DIR must have no tracked, staged, or untracked changes"

if [[ "$allow_initial_identity_roll_forward" == "true" ]]; then
  [[ -n "$old_task_sa" && -n "$old_enqueuer" && -n "$old_runtime" \
     && -n "$old_source_sha_assertion" ]] \
    || die "initial identity roll-forward requires exact prior task, enqueuer, runtime, and source SHA assertions"
  # The maintenance contract may put the recovery scheduler in its own location,
  # so resolve it the same way configure-analysis-preflight-maintenance.sh does
  # rather than assuming the Cloud Tasks queue location.  Both values are
  # validated here, before any gcloud command can receive them.
  recovery_scheduler_job="${PREFLIGHT_TASKS_RECOVERY_SCHEDULER_JOB:-analysis-preflight-recovery}"
  recovery_scheduler_location="${PREFLIGHT_TASKS_MAINTENANCE_LOCATION:-$region}"
  # Bounded repetition above 255 is not portable in Bash 3.2, so the
  # documented 500-character Scheduler job-id limit is checked separately.
  [[ "$recovery_scheduler_job" =~ ^[A-Za-z0-9_-]+$ \
    && ${#recovery_scheduler_job} -le 500 ]] \
    || die "initial identity roll-forward recovery scheduler job name is invalid"
  [[ "$recovery_scheduler_location" =~ ^[a-z]+-[a-z]+[0-9]$ ]] \
    || die "initial identity roll-forward recovery scheduler location is invalid"
  [[ -n "$old_recovery_pause_epoch" ]] \
    || die "initial identity roll-forward requires an exact preflight recovery scheduler pause epoch assertion"
  [[ "$old_recovery_pause_epoch" =~ ^[1-9][0-9]{8,10}$ ]] \
    || die "initial identity roll-forward pause epoch must be strict decimal epoch seconds"
  roll_forward_now="$(date -u +%s)"
  [[ "$roll_forward_now" =~ ^[0-9]+$ ]] \
    || die "initial identity roll-forward could not read a trustworthy wall clock"
  (( old_recovery_pause_epoch <= roll_forward_now )) \
    || die "initial identity roll-forward pause epoch must not be in the future"
  (( roll_forward_now - old_recovery_pause_epoch >= PREFLIGHT_RECOVERY_QUIESCENCE_SECONDS )) \
    || die "initial identity roll-forward requires the ${PREFLIGHT_RECOVERY_QUIESCENCE_SECONDS}s recovery scheduler quiescence window to have elapsed since the asserted pause"
  [[ "$old_source_sha_assertion" =~ ^[0-9a-f]{40}$ ]] \
    || die "initial identity roll-forward prior source SHA must be one exact 40-character commit"
  [[ "$old_source_sha_assertion" != "$source_sha" ]] \
    || die "initial identity roll-forward prior source SHA must differ from the reviewed source SHA"
  old_identity_values=("$old_task_sa" "$old_runtime")
  # An absent prior enqueuer environment value is the reviewed production shape;
  # it is asserted explicitly rather than inferred from an unset variable.
  [[ "$old_enqueuer" == "absent" ]] || old_identity_values+=("$old_enqueuer")
  for old_identity in "${old_identity_values[@]}"; do
    [[ "$old_identity" =~ $service_account_pattern ]] \
      || die "initial identity roll-forward prior identities must be exact service accounts"
    [[ "${old_identity#*@}" == "${project}.iam.gserviceaccount.com" ]] \
      || die "initial identity roll-forward prior identities must belong to the task project"
    # identity_values already spans all eight desired workload identities of
    # both roles; the build identity is the remaining reviewed principal.
    for desired_identity in "${identity_values[@]}" "$build_service_account"; do
      [[ "$old_identity" != "$desired_identity" ]] \
        || die "initial identity roll-forward prior identities must differ from every desired workload identity"
    done
  done
  for ((old_index = 0; old_index < ${#old_identity_values[@]}; old_index += 1)); do
    for ((other_old_index = old_index + 1; other_old_index < ${#old_identity_values[@]}; other_old_index += 1)); do
      [[ "${old_identity_values[$old_index]}" != "${old_identity_values[$other_old_index]}" ]] \
        || die "initial identity roll-forward prior identities must be pairwise distinct"
    done
  done
  [[ "$(manifest_value "$env_file" "$enqueuer_var" 2>/dev/null || true)" == "$enqueuer" ]] \
    || die "initial identity roll-forward requires the runtime manifest to carry the desired $enqueuer_var"
fi

[[ "$deploy_lock_bucket" != */* && "$deploy_lock_bucket" != *[[:space:]]* ]] \
  || die "ANALYSIS_CAPACITY_DEPLOY_LOCK_BUCKET must be one exact bucket name"

numeric_version() {
  local name="$1"
  local value="$2"
  [[ "$value" =~ ^[1-9][0-9]*$ ]] \
    || die "$name must be an exact positive numeric Secret Manager version; latest is forbidden"
}

supabase_secret_version="${ANALYSIS_V2_SUPABASE_SERVICE_ROLE_SECRET_VERSION:-}"
apify_secret_version="${ANALYSIS_V2_APIFY_API_TOKEN_SECRET_VERSION:-}"
image_signing_secret_version="${ANALYSIS_V2_IMAGE_PROXY_SIGNING_SECRET_VERSION:-}"
identity_hmac_secret_version="${ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET_VERSION:-}"
gender_hmac_secret_version="${ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET_VERSION:-}"
numeric_version ANALYSIS_V2_SUPABASE_SERVICE_ROLE_SECRET_VERSION "$supabase_secret_version"
numeric_version ANALYSIS_V2_APIFY_API_TOKEN_SECRET_VERSION "$apify_secret_version"
numeric_version ANALYSIS_V2_IMAGE_PROXY_SIGNING_SECRET_VERSION "$image_signing_secret_version"
numeric_version ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET_VERSION "$identity_hmac_secret_version"
numeric_version ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET_VERSION "$gender_hmac_secret_version"

gemini_provider="$(jq -er '
  if has("ANALYSIS_GEMINI_PROVIDER") then
    .ANALYSIS_GEMINI_PROVIDER | select(. == "vertex" or . == "monogpt")
  else "vertex" end
' "$env_file")" || die "runtime manifest ANALYSIS_GEMINI_PROVIDER must be vertex or monogpt"
monogpt_secret_version="${ANALYSIS_CAPACITY_MONOGPT_SECRET_VERSION:-}"
if [[ "$gemini_provider" == "monogpt" ]]; then
  numeric_version ANALYSIS_CAPACITY_MONOGPT_SECRET_VERSION "$monogpt_secret_version"
elif [[ -n "$monogpt_secret_version" ]]; then
  die "ANALYSIS_CAPACITY_MONOGPT_SECRET_VERSION requires ANALYSIS_GEMINI_PROVIDER=monogpt"
fi

result_images_enabled="$(jq -er '
  if has("ANALYSIS_V2_RESULT_IMAGES_ENABLED") then
    .ANALYSIS_V2_RESULT_IMAGES_ENABLED | select(. == "true" or . == "false")
  else "false" end
' "$env_file")" || die "runtime manifest ANALYSIS_V2_RESULT_IMAGES_ENABLED must be the string true or false"
result_image_manifest_env="$(jq -c '
  to_entries
  | map(select(.key == "ANALYSIS_V2_RESULT_IMAGES_ENABLED" or (.key | startswith("ANALYSIS_V2_RESULT_IMAGE_")))
      | {name: .key, value: .value})
' "$env_file")"
r2_access_key_id_secret_version="${ANALYSIS_V2_RESULT_IMAGE_R2_ACCESS_KEY_ID_SECRET_VERSION:-}"
r2_secret_access_key_secret_version="${ANALYSIS_V2_RESULT_IMAGE_R2_SECRET_ACCESS_KEY_SECRET_VERSION:-}"
result_image_object_hmac_secret_version="${ANALYSIS_V2_RESULT_IMAGE_OBJECT_HMAC_SECRET_VERSION:-}"
if [[ "$result_images_enabled" == "true" ]]; then
  [[ "$role" == "paid" ]] || die "retained result images are allowed only for the paid worker"
  jq -e 'all(.[];
    .name == "ANALYSIS_V2_RESULT_IMAGES_ENABLED"
    or .name == "ANALYSIS_V2_RESULT_IMAGE_R2_ENDPOINT"
    or .name == "ANALYSIS_V2_RESULT_IMAGE_R2_BUCKET")' <<<"$result_image_manifest_env" >/dev/null \
    || die "runtime manifest contains an unsupported retained result image key"
  jq -e '.ANALYSIS_V2_RESULT_IMAGE_R2_ENDPOINT
    | type == "string" and test("\\Ahttps://[a-f0-9]{32}\\.r2\\.cloudflarestorage\\.com\\z")' "$env_file" >/dev/null \
    || die "ANALYSIS_V2_RESULT_IMAGE_R2_ENDPOINT must be the exact private Cloudflare R2 account endpoint"
  jq -e '.ANALYSIS_V2_RESULT_IMAGE_R2_BUCKET
    | type == "string" and test("\\A[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\\z")' "$env_file" >/dev/null \
    || die "ANALYSIS_V2_RESULT_IMAGE_R2_BUCKET is invalid"
  numeric_version ANALYSIS_V2_RESULT_IMAGE_R2_ACCESS_KEY_ID_SECRET_VERSION "$r2_access_key_id_secret_version"
  numeric_version ANALYSIS_V2_RESULT_IMAGE_R2_SECRET_ACCESS_KEY_SECRET_VERSION "$r2_secret_access_key_secret_version"
  numeric_version ANALYSIS_V2_RESULT_IMAGE_OBJECT_HMAC_SECRET_VERSION "$result_image_object_hmac_secret_version"
  result_image_secret_refs=(
    "ANALYSIS_V2_RESULT_IMAGE_R2_ACCESS_KEY_ID|$R2_ACCESS_KEY_ID_SECRET_ID|$r2_access_key_id_secret_version"
    "ANALYSIS_V2_RESULT_IMAGE_R2_SECRET_ACCESS_KEY|$R2_SECRET_ACCESS_KEY_SECRET_ID|$r2_secret_access_key_secret_version"
    "ANALYSIS_V2_RESULT_IMAGE_OBJECT_HMAC_SECRET|$RESULT_IMAGE_OBJECT_HMAC_SECRET_ID|$result_image_object_hmac_secret_version"
  )
else
  jq -e 'all(.[]; .name == "ANALYSIS_V2_RESULT_IMAGES_ENABLED")' <<<"$result_image_manifest_env" >/dev/null \
    && [[ -z "$r2_access_key_id_secret_version$r2_secret_access_key_secret_version$result_image_object_hmac_secret_version" ]] \
    || die "retained result image endpoint, bucket, and secret versions require ANALYSIS_V2_RESULT_IMAGES_ENABLED=true"
fi

if [[ "$mode" == "check" || "$mode" == "apply" ]]; then
  github_ci_script="$(dirname "$0")/require-github-ci-success.sh"
  [[ -f "$github_ci_script" ]] || die "require-github-ci-success.sh is missing"
  bash "$github_ci_script" "$source_sha"
fi

supabase_public_url="$(manifest_value "$build_env_file" NEXT_PUBLIC_SUPABASE_URL)"

call_capacity_activation_readiness_rpc() {
  local response
  response="$({
    gcloud secrets versions access "$supabase_secret_version" \
      "--secret=$SUPABASE_SECRET_ID" \
      "--project=$project" \
      --no-log-http \
      --verbosity=error \
      --quiet \
      | awk '
          NR == 1 && length($0) > 0 {
            printf "apikey: %s\n", $0
            printf "Authorization: Bearer %s\n", $0
            next
          }
          { exit 42 }
          END { if (NR != 1) exit 42 }
        '
  } | curl --disable --silent --show-error --fail-with-body \
      --header @- \
      --request POST \
      --header 'Content-Type: application/json' \
      --proto '=https' \
      --max-redirs 0 \
      --url "${supabase_public_url%/}/rest/v1/rpc/analysis_capacity_activation_readiness" \
      --data-binary '{}')" || return 1
  printf '%s\n' "$response"
}

verify_capacity_activation_readiness() {
  local response
  [[ "$stage" != "bootstrap" ]] || return 0
  command -v curl >/dev/null 2>&1 || die "curl is required for the authoritative capacity activation barrier"
  response="$(call_capacity_activation_readiness_rpc)" \
    || die "authoritative capacity activation readiness could not be obtained"
  jq -e '
    (keys | sort) == ([
      "ready",
      "legacyActiveProviderRuns",
      "legacyActivePreflightRuns",
      "legacyActiveProfileRepairRuns",
      "legacyActiveV1ProviderRuns",
      "legacyActiveProcessingClaims",
      "legacyActiveV2JobClaims",
      "legacyActiveProfileProviderCanaryRuns",
      "legacyActiveOldTargetInvocations",
      "legacyActiveQueuedPreflightTasks",
      "legacyActiveQueuedV2Tasks",
      "legacyActiveFreshAdmissions",
      "legacyActiveBetaPrepare",
      "unreconciledProviderRuns",
      "unreconciledPreflightRuns",
      "unreconciledProfileRepairRuns",
      "unreconciledV1ProviderRuns",
      "unreconciledProfileProviderCanaryRuns",
      "legacyActiveTotal",
      "unreconciledTotal"
    ] | sort)
    and .ready == true
    and ([
      .legacyActiveProviderRuns,
      .legacyActivePreflightRuns,
      .legacyActiveProfileRepairRuns,
      .legacyActiveV1ProviderRuns,
      .legacyActiveProcessingClaims,
      .legacyActiveV2JobClaims,
      .legacyActiveProfileProviderCanaryRuns,
      .legacyActiveOldTargetInvocations,
      .legacyActiveQueuedPreflightTasks,
      .legacyActiveQueuedV2Tasks,
      .legacyActiveFreshAdmissions,
      .legacyActiveBetaPrepare,
      .unreconciledProviderRuns,
      .unreconciledPreflightRuns,
      .unreconciledProfileRepairRuns,
      .unreconciledV1ProviderRuns,
      .unreconciledProfileProviderCanaryRuns,
      .legacyActiveTotal,
      .unreconciledTotal
    ] | all(type == "number" and . == 0))
  ' <<<"$response" >/dev/null \
    || die "authoritative capacity activation barrier is not ready; legacy active or unreconciled provider work remains"
  log "verified: authoritative zero legacy active/ambiguous and unreconciled provider ledger barrier"
}

call_public_freeze_readiness() {
  curl --disable --proto '=https' --tlsv1.2 \
    --max-redirs 0 --connect-timeout 10 --max-time 30 \
    --fail --silent --show-error \
    --request GET \
    --header 'Accept: application/json' \
    --url "$public_freeze_readiness_url"
}

validate_public_readiness_v3_wire() {
  local payload="$1"
  local result
  result="$(printf '%s' "$payload" \
    | npx --no-install tsx "$SCRIPT_DIR/validate-analysis-public-readiness.ts" --shape-only 2>/dev/null)" \
    || die "public freeze readiness failed strict v3 wire validation"
  [[ "$result" == 'PASS' ]] \
    || die "public freeze readiness failed strict v3 wire validation"
}

verify_legacy_quiescence() {
  [[ "$stage" != "bootstrap" ]] || return 0
  local queue_json
  local task_json
  local public_json
  queue_json="$(gcloud tasks queues describe "$legacy_queue" \
    "--project=$legacy_queue_project" \
    "--location=$legacy_queue_location" \
    '--format=json')" \
    || die "legacy Cloud Tasks queue could not be observed"
  jq -e --arg queue "$legacy_queue" '
    ((.name // "") | endswith("/queues/" + $queue))
    and (.state // "") == "PAUSED"
  ' <<<"$queue_json" >/dev/null \
    || die "legacy Cloud Tasks queue is not the exact PAUSED queue"
  task_json="$(gcloud tasks list \
    "--queue=$legacy_queue" \
    "--project=$legacy_queue_project" \
    "--location=$legacy_queue_location" \
    '--format=json')" \
    || die "legacy Cloud Tasks queue contents could not be observed"
  jq -e 'type == "array" and length == 0' <<<"$task_json" >/dev/null \
    || die "legacy Cloud Tasks queue is not empty"
  public_json="$(call_public_freeze_readiness)" \
    || die "public freeze readiness observation failed"
  validate_public_readiness_v3_wire "$public_json"
  jq -e --arg schema_version "$PUBLIC_READINESS_SCHEMA_VERSION" \
    --arg source_sha "$source_sha" \
    --arg target_resource "$legacy_target_resource" \
    --arg preflight_version "$PREFLIGHT_PRODUCER_CONFIG_FINGERPRINT_VERSION" \
    --arg paid_version "$PAID_PRODUCER_CONFIG_FINGERPRINT_VERSION" '
    .schemaVersion == $schema_version
    and .ready == true
    and (.stage == "initial" or .stage == "expanded")
    and .freezeMode == "drain-and-block"
    and .publicFreezeEnabled == true
    and .sourceSha == $source_sha
    and .legacyTargetResource == $target_resource
    and .preflightProducerConfigFingerprintVersion == $preflight_version
    and .preflightProducerConfigReady == true
    and (.preflightProducerConfigFingerprint | type == "string" and test("^[0-9a-f]{64}$"))
    and .paidProducerConfigFingerprintVersion == $paid_version
    and .paidProducerConfigReady == true
    and (.paidProducerConfigFingerprint | type == "string" and test("^[0-9a-f]{64}$"))
    and (.analysisV2AdmissionEnabled | type == "boolean")
    and (.earlybirdWebhookAutoAdmissionEnabled | type == "boolean")
    and ((.routes | keys | sort) == ["/api/analysis/run", "/api/analysis/start", "/api/analysis/step"])
    and ([.routes[] | select(.gateState == "frozen" and .expectedStatus == 410 and .gateBeforeRuntime == true)] | length) == 3
  ' <<<"$public_json" >/dev/null \
    || die "public freeze readiness does not expose exact gate-before-runtime freeze evidence"
  probe_legacy_route() {
    local route="$1"
    local body_file
    local status
    body_file="$(mktemp "${TMPDIR:-/tmp}/analysis-capacity-public-freeze.XXXXXX")"
    if ! status="$(curl --disable --proto '=https' --tlsv1.2 \
      --max-redirs 0 --connect-timeout 10 --max-time 30 \
      --silent --show-error \
      --request POST \
      --header 'Accept: application/json' \
      --header 'Content-Type: application/json' \
      --data-binary '{}' \
      --output "$body_file" \
      --write-out '%{http_code}' \
      --url "${legacy_public_origin}${route}")"; then
      rm -f -- "$body_file"
      die "public V1 freeze probe failed for $route"
    fi
    if [[ "$status" != '410' ]]; then
      rm -f -- "$body_file"
      die "public V1 freeze probe for $route returned HTTP $status, expected 410"
    fi
    jq -e '
      type == "object"
      and ((keys | sort) == ["code"] or (keys | sort) == ["code", "error"])
      and .code == "LEGACY_ANALYSIS_FROZEN"
      and ((has("error") | not) or (.error | type == "string"))
    ' \
      "$body_file" >/dev/null 2>&1 \
      || { rm -f -- "$body_file"; die "public V1 freeze probe for $route did not return exact LEGACY_ANALYSIS_FROZEN JSON"; }
    rm -f -- "$body_file"
  }
  for legacy_route in /api/analysis/start /api/analysis/step /api/analysis/run; do
    probe_legacy_route "$legacy_route"
  done
  log "verified: legacy queue $legacy_queue is paused and empty; public target $legacy_target_url is frozen"
}

origin_from_public_url() {
  local url="$1"
  if [[ "$url" =~ ^(https://[A-Za-z0-9.-]+(:[0-9]+)?)(/|$) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

escape_curl_config_value() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "$value"
}

normalize_preflight_target_url() {
  local value="$1"
  [[ "$value" =~ ^https://([A-Za-z0-9.-]+)(:([0-9]+))?/api/analysis/preflight/worker$ ]] \
    || return 1
  local host
  host="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')"
  local port="${BASH_REMATCH[3]:-}"
  local normalized_port
  normalized_port="$(normalize_preflight_port "$port")" || return 1
  if [[ -n "$normalized_port" ]]; then
    printf 'https://%s:%s/api/analysis/preflight/worker\n' "$host" "$normalized_port"
  else
    printf 'https://%s/api/analysis/preflight/worker\n' "$host"
  fi
}

normalize_preflight_port() {
  local port="$1"
  [[ -z "$port" ]] && return 0
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || return 1
  while [[ "${port:0:1}" == '0' && "${#port}" -gt 1 ]]; do
    port="${port:1}"
  done
  [[ "$port" -le 65535 ]] || return 1
  [[ "$port" == '443' ]] && return 0
  printf '%s\n' "$port"
}

normalize_preflight_audience() {
  local value="$1"
  [[ "$value" =~ ^https://([A-Za-z0-9.-]+)(:([0-9]+))?/?$ ]] \
    || return 1
  local host
  host="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')"
  local port="${BASH_REMATCH[3]:-}"
  local normalized_port
  normalized_port="$(normalize_preflight_port "$port")" || return 1
  if [[ -n "$normalized_port" ]]; then
    printf 'https://%s:%s\n' "$host" "$normalized_port"
  else
    printf 'https://%s\n' "$host"
  fi
}

normalize_paid_target_url() {
  local value="$1"
  [[ "$value" =~ ^https://([A-Za-z0-9.-]+)(:([0-9]+))?/api/analysis/v2/worker$ ]] \
    || return 1
  local host
  host="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')"
  local port="${BASH_REMATCH[3]:-}"
  local normalized_port
  normalized_port="$(normalize_preflight_port "$port")" || return 1
  if [[ -n "$normalized_port" ]]; then
    printf 'https://%s:%s/api/analysis/v2/worker\n' "$host" "$normalized_port"
  else
    printf 'https://%s/api/analysis/v2/worker\n' "$host"
  fi
}

normalize_paid_audience() {
  local value="$1"
  [[ "$value" =~ ^https://([A-Za-z0-9.-]+)(:([0-9]+))?/?$ ]] \
    || return 1
  local host
  host="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')"
  local port="${BASH_REMATCH[3]:-}"
  local normalized_port
  normalized_port="$(normalize_preflight_port "$port")" || return 1
  if [[ -n "$normalized_port" ]]; then
    printf 'https://%s:%s\n' "$host" "$normalized_port"
  else
    printf 'https://%s\n' "$host"
  fi
}

preflight_producer_config_fingerprint() {
  local producer_service_account="$1"
  local producer_target="$2"
  local producer_audience="$3"
  local normalized_target
  local normalized_audience
  local normalized_service_account
  normalized_target="$(normalize_preflight_target_url "$producer_target")" || return 1
  normalized_audience="$(normalize_preflight_audience "$producer_audience")" || return 1
  normalized_service_account="$(printf '%s' "$producer_service_account" | tr '[:upper:]' '[:lower:]')"
  local target_origin="${normalized_target%/api/analysis/preflight/worker}"
  [[ "$target_origin" == "$normalized_audience" ]] || return 1
  local serialized
  serialized="$(printf '%s\n%s\n%s\n%s' \
    'preflight-producer-config-v1' \
    "$normalized_service_account" \
    "$normalized_target" \
    "$normalized_audience")"
  local fingerprint
  if command -v sha256sum >/dev/null 2>&1; then
    fingerprint="$(printf '%s' "$serialized" | sha256sum | cut -d' ' -f1)"
  elif command -v shasum >/dev/null 2>&1; then
    fingerprint="$(printf '%s' "$serialized" | shasum -a 256 | cut -d' ' -f1)"
  else
    return 1
  fi
  [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$fingerprint"
}

paid_producer_config_fingerprint() {
  local producer_service_account="$1"
  local producer_target="$2"
  local producer_audience="$3"
  local normalized_target
  local normalized_audience
  local normalized_service_account
  normalized_target="$(normalize_paid_target_url "$producer_target")" || return 1
  normalized_audience="$(normalize_paid_audience "$producer_audience")" || return 1
  normalized_service_account="$(printf '%s' "$producer_service_account" | tr '[:upper:]' '[:lower:]')"
  local target_origin="${normalized_target%/api/analysis/v2/worker}"
  [[ "$target_origin" == "$normalized_audience" ]] || return 1
  local serialized
  serialized="$(printf '%s\n%s\n%s\n%s' \
    "$PAID_PRODUCER_CONFIG_FINGERPRINT_VERSION" \
    "$normalized_service_account" \
    "$normalized_target" \
    "$normalized_audience")"
  local fingerprint
  if command -v sha256sum >/dev/null 2>&1; then
    fingerprint="$(printf '%s' "$serialized" | sha256sum | cut -d' ' -f1)"
  elif command -v shasum >/dev/null 2>&1; then
    fingerprint="$(printf '%s' "$serialized" | shasum -a 256 | cut -d' ' -f1)"
  else
    return 1
  fi
  [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$fingerprint"
}

verify_role_next_deploy_environment() {
  local role_label
  local required_service_account_key
  local required_target_key
  local required_audience_key
  if [[ "$role" == 'preflight' ]]; then
    role_label='preflight'
    required_service_account_key='PREFLIGHT_TASKS_SERVICE_ACCOUNT_EMAIL'
    required_target_key='PREFLIGHT_TASKS_TARGET_URL'
    required_audience_key='PREFLIGHT_TASKS_OIDC_AUDIENCE'
  else
    role_label='paid'
    required_service_account_key='ANALYSIS_V2_TASKS_SERVICE_ACCOUNT_EMAIL'
    required_target_key='ANALYSIS_V2_TASKS_TARGET_URL'
    required_audience_key='ANALYSIS_V2_TASKS_OIDC_AUDIENCE'
  fi
  local vercel_api_base="$1"
  local vercel_project_id="$2"
  local escaped_token="$3"
  # Vercel's v10 project-env endpoint is the authoritative complete-list
  # response. It has no supported limit/until pagination parameters; adding
  # cursor requests here would create an unverifiable partial-observation
  # contract.
  local vercel_env_url="$vercel_api_base/v10/projects/$vercel_project_id/env"
  local query_separator='?'
  if [[ -n "${VERCEL_TEAM_ID:-}" ]]; then
    vercel_env_url+="${query_separator}teamId=${VERCEL_TEAM_ID}"
  fi
  local vercel_env_json
  vercel_env_json="$(curl --disable --proto '=https' --tlsv1.2 \
    --max-redirs 0 --connect-timeout 10 --max-time 30 \
    --fail --silent --show-error --url "$vercel_env_url" \
    --header 'Accept: application/json' --config - 2>/dev/null <<EOF
header = "Authorization: Bearer $escaped_token"
EOF
  )" || die "Vercel next-deploy $role_label environment lookup failed"
  local env_metadata
  env_metadata="$(jq -e -c '
    if type != "object" then error("response-not-object")
    elif ((keys | sort) != ["envs", "hiddenProductionEnvCount"]) then error("response-variant")
    elif (.envs | type) != "array" then error("envs-not-array")
    elif (.hiddenProductionEnvCount | type) != "number" then error("hidden-count-not-number")
    elif (.hiddenProductionEnvCount < 0
      or .hiddenProductionEnvCount != (.hiddenProductionEnvCount | floor)) then error("hidden-count-not-integer")
    elif .hiddenProductionEnvCount != 0 then error("hidden-production-values")
    elif any(.envs[];
      type != "object"
      or ((.key? | type) != "string")
      or ((.key? | length) == 0)
      or (((.target? | type) != "array") and ((.target? | type) != "string"))
      or (((.target? | type) == "array") and any(.target[]?; type != "string"))
    ) then error("env-metadata-malformed")
    else [.envs[] | {key: .key, target: .target}]
    end
  ' <<<"$vercel_env_json" 2>/dev/null)" \
    || {
      if jq -e '
        if (.hiddenProductionEnvCount? | type) != "number" then false
        elif (.hiddenProductionEnvCount | floor) != .hiddenProductionEnvCount then false
        elif .hiddenProductionEnvCount > 0 then true
        else false
        end
      ' \
        <<<"$vercel_env_json" >/dev/null 2>&1; then
        die "next-deploy Vercel $role_label environment has hidden production values"
      fi
      die "next-deploy Vercel $role_label environment response is malformed"
    }
  vercel_env_json=''
  jq -e \
    --arg required_service_account_key "$required_service_account_key" \
    --arg required_target_key "$required_target_key" \
    --arg required_audience_key "$required_audience_key" \
    '
    def production_target:
      ((.target // [])
        | if type == "array" then index("production") != null
          else . == "production" end);
    type == "array"
    and ([.[] | select(.key == $required_service_account_key and production_target)] | length) == 1
    and ([.[] | select(.key == $required_target_key and production_target)] | length) == 1
    and ([.[] | select(.key == $required_audience_key and production_target)] | length) == 1
  ' <<<"$env_metadata" >/dev/null 2>&1 \
    || die "next-deploy Vercel $role_label environment is missing required production keys"
  log "verified: next-deploy Vercel $role_label environment has required production keys"
}

verify_role_runtime_fingerprint() {
  local role_label
  local producer_version
  local producer_fingerprint_field
  local producer_ready_field
  local producer_task_key
  local producer_target_key
  local producer_audience_key
  if [[ "$role" == 'preflight' ]]; then
    role_label='preflight'
    producer_version="$PREFLIGHT_PRODUCER_CONFIG_FINGERPRINT_VERSION"
    producer_fingerprint_field='preflightProducerConfigFingerprint'
    producer_ready_field='preflightProducerConfigReady'
    producer_task_key='PREFLIGHT_TASKS_SERVICE_ACCOUNT_EMAIL'
    producer_target_key='PREFLIGHT_TASKS_TARGET_URL'
    producer_audience_key='PREFLIGHT_TASKS_OIDC_AUDIENCE'
  else
    role_label='paid'
    producer_version="$PAID_PRODUCER_CONFIG_FINGERPRINT_VERSION"
    producer_fingerprint_field='paidProducerConfigFingerprint'
    producer_ready_field='paidProducerConfigReady'
    producer_task_key='ANALYSIS_V2_TASKS_SERVICE_ACCOUNT_EMAIL'
    producer_target_key='ANALYSIS_V2_TASKS_TARGET_URL'
    producer_audience_key='ANALYSIS_V2_TASKS_OIDC_AUDIENCE'
  fi
  local manifest_task_sa
  local manifest_target
  local manifest_audience
  manifest_task_sa="$(manifest_value "$env_file" "$producer_task_key" 2>/dev/null)" \
    || die "reviewed $role_label producer contract is missing its task identity"
  manifest_target="$(manifest_value "$env_file" "$producer_target_key" 2>/dev/null)" \
    || die "reviewed $role_label producer contract is missing its target"
  manifest_audience="$(manifest_value "$env_file" "$producer_audience_key" 2>/dev/null)" \
    || die "reviewed $role_label producer contract is missing its audience"
  local expected_fingerprint
  if [[ "$role" == 'preflight' ]]; then
    expected_fingerprint="$(preflight_producer_config_fingerprint \
    "$manifest_task_sa" "$manifest_target" "$manifest_audience")" \
      || die "reviewed $role_label producer contract could not be fingerprinted"
  else
    expected_fingerprint="$(paid_producer_config_fingerprint \
      "$manifest_task_sa" "$manifest_target" "$manifest_audience")" \
      || die "reviewed $role_label producer contract could not be fingerprinted"
  fi
  local public_json
  public_json="$(call_public_freeze_readiness)" \
    || die "active Vercel $role_label producer readiness observation failed"
  validate_public_readiness_v3_wire "$public_json"
  jq -e \
    --arg schema_version "$PUBLIC_READINESS_SCHEMA_VERSION" \
    --arg source_sha "$source_sha" \
    --arg target_resource "$legacy_target_resource" \
    --arg version "$producer_version" \
    --arg expected "$expected_fingerprint" \
    --arg preflight_version "$PREFLIGHT_PRODUCER_CONFIG_FINGERPRINT_VERSION" \
    --arg paid_version "$PAID_PRODUCER_CONFIG_FINGERPRINT_VERSION" \
    --arg producer_version_field "${role_label}ProducerConfigFingerprintVersion" \
    --arg producer_fingerprint_field "$producer_fingerprint_field" \
    --arg producer_ready_field "$producer_ready_field" \
    '
      type == "object"
      and .schemaVersion == $schema_version
      and .ready == true
      and (.stage == "initial" or .stage == "expanded")
      and .freezeMode == "drain-and-block"
      and .publicFreezeEnabled == true
      and .sourceSha == $source_sha
      and .legacyTargetResource == $target_resource
      and .preflightProducerConfigFingerprintVersion == $preflight_version
      and .preflightProducerConfigReady == true
      and (.preflightProducerConfigFingerprint | type == "string")
      and (.preflightProducerConfigFingerprint | test("^[0-9a-f]{64}$"))
      and .paidProducerConfigFingerprintVersion == $paid_version
      and .paidProducerConfigReady == true
      and (.paidProducerConfigFingerprint | type == "string")
      and (.paidProducerConfigFingerprint | test("^[0-9a-f]{64}$"))
      and ((.routes | keys | sort) == ["/api/analysis/run", "/api/analysis/start", "/api/analysis/step"])
      and ([.routes[] | select(.gateState == "frozen" and .expectedStatus == 410 and .gateBeforeRuntime == true)] | length) == 3
      and .[$producer_version_field] == $version
      and .[$producer_ready_field] == true
      and (.[ $producer_fingerprint_field ] | type == "string")
      and (.[ $producer_fingerprint_field ] | test("^[0-9a-f]{64}$"))
      and .[$producer_fingerprint_field] == $expected
      and (.analysisV2AdmissionEnabled | type == "boolean")
      and (.earlybirdWebhookAutoAdmissionEnabled | type == "boolean")
    ' <<<"$public_json" >/dev/null 2>&1 \
    || die "active Vercel $role_label producer fingerprint does not match the reviewed contract"
  if [[ "$role" == 'preflight' ]]; then
    preflight_runtime_fingerprint_verified='true'
  else
    paid_runtime_fingerprint_verified='true'
  fi
  log "verified: active Vercel $role_label producer fingerprint agrees with the reviewed contract"
}

verify_vercel_public_deployment() {
  [[ "$stage" != "bootstrap" ]] || return 0
  local vercel_project_id="${VERCEL_PROJECT_ID:-}"
  local vercel_token="${VERCEL_TOKEN:-}"
  local vercel_api_base="${VERCEL_API_BASE_URL:-https://api.vercel.com}"
  [[ -n "$vercel_project_id" && "$vercel_project_id" =~ ^[A-Za-z0-9_-]{1,128}$ ]] \
    || die "active capacity stages require a valid VERCEL_PROJECT_ID"
  [[ -n "$vercel_token" && "$vercel_token" != *[[:space:]]* \
     && ${#vercel_token} -ge 8 && ${#vercel_token} -le 512 ]] \
    || die "active capacity stages require a valid VERCEL_TOKEN"
  [[ "$vercel_api_base" =~ ^https://[^[:space:]]+$ ]] \
    || die "VERCEL_API_BASE_URL must be an HTTPS origin"
  vercel_api_base="${vercel_api_base%/}"
  local vercel_list_url="$vercel_api_base/v6/deployments?projectId=$vercel_project_id&target=production&limit=20"
  local vercel_alias_url
  if [[ -n "${VERCEL_TEAM_ID:-}" ]]; then
    [[ "${VERCEL_TEAM_ID}" =~ ^[A-Za-z0-9_-]{1,128}$ ]] \
      || die "VERCEL_TEAM_ID contains unsupported characters"
    vercel_list_url+="&teamId=${VERCEL_TEAM_ID}"
  fi
  local escaped_token
  escaped_token="$(escape_curl_config_value "$vercel_token")"
  local vercel_json
  vercel_json="$(curl --disable --proto '=https' --tlsv1.2 \
    --max-redirs 0 --connect-timeout 10 --max-time 30 \
    --fail --silent --show-error --url "$vercel_list_url" \
    --header 'Accept: application/json' --config - 2>/dev/null <<EOF
header = "Authorization: Bearer $escaped_token"
EOF
  )" || die "Vercel production deployment lookup failed"
  local deployment_json
  deployment_json="$(jq -cer '
    [ .deployments[]?
      | select((.target // "") == "production")
      | select((.readyState // .state // "") == "READY")
    ] | first // empty
  ' <<<"$vercel_json" 2>/dev/null)" \
    || die "Vercel has no ready production deployment record"
  local deployment_id
  deployment_id="$(jq -er '(.uid // .id // empty) | strings' <<<"$deployment_json" 2>/dev/null)" \
    || die "selected Vercel production deployment has no immutable uid/id"
  [[ "$deployment_id" =~ ^[A-Za-z0-9_-]{1,128}$ ]] \
    || die "selected Vercel deployment uid/id is invalid"
  local vercel_sha
  vercel_sha="$(jq -er '(.meta.githubCommitSha // .meta.gitCommitSha // .gitSource.sha // empty)' \
    <<<"$deployment_json" 2>/dev/null)" \
    || die "Vercel has no ready production deployment Git SHA"
  [[ "$vercel_sha" == "$source_sha" ]] \
    || die "Vercel production SHA does not match the deployed source SHA"
  if [[ -n "${ANALYSIS_CAPACITY_SOURCE_SHA:-}" \
     && "${ANALYSIS_CAPACITY_SOURCE_SHA}" != "$source_sha" ]]; then
    die "ANALYSIS_CAPACITY_SOURCE_SHA does not match the reviewed source SHA"
  fi

  local public_origin
  public_origin="$(origin_from_public_url "$public_freeze_readiness_url")" \
    || die "public freeze readiness URL has no canonical HTTPS origin"
  local legacy_origin
  legacy_origin="$(origin_from_public_url "$legacy_target_url")" \
    || die "legacy V1 target URL has no canonical HTTPS origin"
  [[ "$public_origin" == "$legacy_origin" ]] \
    || die "public readiness and legacy V1 target URLs must share the exact same origin"

  local origin_match="false"
  local observed_origin
  observed_origin="$(jq -r '(.url // empty)' <<<"$deployment_json")"
  if [[ -n "$observed_origin" ]]; then
    observed_origin="$(origin_from_public_url "https://${observed_origin#https://}" || true)"
    [[ "$observed_origin" == "$public_origin" ]] && origin_match="true"
  fi
  vercel_alias_url="$vercel_api_base/v2/deployments/$deployment_id/aliases"
  if [[ -n "${VERCEL_TEAM_ID:-}" ]]; then
    vercel_alias_url+="?teamId=${VERCEL_TEAM_ID}"
  fi
  local aliases_json
  aliases_json="$(curl --disable --proto '=https' --tlsv1.2 \
    --max-redirs 0 --connect-timeout 10 --max-time 30 \
    --fail --silent --show-error --url "$vercel_alias_url" \
    --header 'Accept: application/json' --config - 2>/dev/null <<EOF
header = "Authorization: Bearer $escaped_token"
EOF
  )" || die "selected Vercel deployment aliases lookup failed"
  jq -e --arg deployment_id "$deployment_id" '
    type == "object"
    and (.aliases | type == "array")
    and all(.aliases[];
      type == "object"
      and (.uid | type == "string")
      and (.alias | type == "string")
      and (.created | type == "string")
      and (.alias | test("^[A-Za-z0-9.-]+$"))
      and (.alias | test("(^|\\.)[A-Za-z0-9-]+\\.[A-Za-z]{2,}$"))
      and ((.deploymentId? // .deployment_id? // null) == null
        or ((.deploymentId? // .deployment_id?) | tostring) == $deployment_id)
    )
  ' <<<"$aliases_json" >/dev/null 2>&1 \
    || die "selected Vercel deployment aliases response is malformed or belongs to another deployment"
  while IFS= read -r alias_domain; do
    [[ -n "$alias_domain" ]] || continue
    observed_origin="$(origin_from_public_url "https://$alias_domain" || true)"
    if [[ "$observed_origin" == "$public_origin" ]]; then
      origin_match="true"
      break
    fi
  done < <(jq -r '.aliases[]?.alias' <<<"$aliases_json")
  [[ "$origin_match" == "true" ]] \
    || die "public freeze origin does not match the selected READY Vercel deployment URL or exact alias"
  verify_role_next_deploy_environment "$vercel_api_base" "$vercel_project_id" "$escaped_token"
  verify_role_runtime_fingerprint
  log "verified: public freeze origin is bound to Vercel deployment $deployment_id at reviewed source SHA"
}

selected_slot="${ANALYSIS_V2_APIFY_API_TOKEN_SLOT:-}"
[[ "$selected_slot" =~ ^(primary|secondary|tertiary|quaternary|quinary|senary|septenary|octonary|nonary|tenth)$ ]] \
  || die "ANALYSIS_V2_APIFY_API_TOKEN_SLOT is invalid"
if [[ "$role" == "paid" && "$stage" != "bootstrap" ]]; then
  [[ "$selected_slot" == "secondary" ]] \
    || die "active paid worker must select ANALYSIS_V2_APIFY_API_TOKEN_SLOT=secondary"
fi
require_manifest_value "$env_file" ANALYSIS_V2_APIFY_API_TOKEN_SLOT "$selected_slot"
selected_slot_upper="$(printf '%s' "$selected_slot" | tr '[:lower:]' '[:upper:]')"
apify_env_key="APIFY_${selected_slot_upper}_API_TOKEN"

secret_ref_entries=(
  "$apify_env_key|ai-baram-v2-apify-$selected_slot|$apify_secret_version"
  "SUPABASE_SERVICE_ROLE_KEY|$SUPABASE_SECRET_ID|$supabase_secret_version"
  "IMAGE_PROXY_SIGNING_SECRET|$IMAGE_SIGNING_SECRET_ID|$image_signing_secret_version"
  "ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET|$PREFLIGHT_IDENTITY_HMAC_SECRET_ID|$identity_hmac_secret_version"
  "ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET|$GENDER_ROUTING_HMAC_SECRET_ID|$gender_hmac_secret_version"
)
if [[ "$gemini_provider" == "monogpt" ]]; then
  secret_ref_entries+=("ANALYSIS_MONOGPT_OPENROUTER_KEY|$MONOGPT_SECRET_ID|$monogpt_secret_version")
fi
if [[ "$role" == "paid" ]]; then
  amplitude_secret_version="${ANALYSIS_CAPACITY_AMPLITUDE_API_KEY_SECRET_VERSION:-}"
  if [[ -z "$amplitude_secret_version" && "$service" == "analysis-paid-worker" \
      && "$project" == "gen-lang-client-0311522474" ]]; then
    amplitude_secret_version=1
  fi
  if [[ -n "$amplitude_secret_version" ]]; then
    numeric_version ANALYSIS_CAPACITY_AMPLITUDE_API_KEY_SECRET_VERSION "$amplitude_secret_version"
    secret_ref_entries+=("AMPLITUDE_API_KEY|$AMPLITUDE_INGESTION_SECRET_ID|$amplitude_secret_version")
  fi
fi
expected_result_image_env="$result_image_manifest_env"
if [[ "$result_images_enabled" == "true" ]]; then
  secret_ref_entries+=("${result_image_secret_refs[@]}")
  expected_result_image_env="$(printf '%s\n' "${result_image_secret_refs[@]}" | jq -Rnc \
    --argjson plain "$result_image_manifest_env" '
      ($plain + [inputs | split("|") | {name: .[0], valueFrom: {secretKeyRef: {name: .[1], key: .[2]}}}])
      | sort_by(.name)
    ')"
fi

additional_refs="${ANALYSIS_V2_APIFY_ADDITIONAL_SECRET_VERSIONS:-}"
if [[ -n "$additional_refs" ]]; then
  IFS=',' read -r -a additional_entries <<<"$additional_refs"
  for entry in "${additional_entries[@]}"; do
    slot="${entry%%:*}"
    version="${entry#*:}"
    [[ "$entry" == "$slot:$version" && -n "$slot" && -n "$version" ]] \
      || die "ANALYSIS_V2_APIFY_ADDITIONAL_SECRET_VERSIONS must be slot:version entries"
    [[ "$slot" =~ ^(primary|secondary|tertiary|quaternary|quinary|senary|septenary|octonary|nonary|tenth)$ ]] \
      || die "invalid additional Apify credential slot"
    numeric_version ANALYSIS_V2_APIFY_ADDITIONAL_SECRET_VERSIONS "$version"
    [[ "$slot" != "$selected_slot" ]] || die "additional Apify refs must not repeat selected slot"
    slot_upper="$(printf '%s' "$slot" | tr '[:lower:]' '[:upper:]')"
    secret_ref_entries+=("APIFY_${slot_upper}_API_TOKEN|ai-baram-v2-apify-$slot|$version")
  done
fi
if [[ "$role" == "preflight" ]]; then
  preflight_slots="${PREFLIGHT_APIFY_API_TOKEN_SLOTS:-$PREFLIGHT_APIFY_API_TOKEN_SLOTS_VALUE}"
  IFS=',' read -r -a required_preflight_slots <<<"$preflight_slots"
  [[ "$preflight_slots" == "$PREFLIGHT_APIFY_API_TOKEN_SLOTS_VALUE" ]] \
    || die "PREFLIGHT_APIFY_API_TOKEN_SLOTS must remain exactly $PREFLIGHT_APIFY_API_TOKEN_SLOTS_VALUE"
  slot_is_preflight="false"
  for slot in "${required_preflight_slots[@]}"; do
    [[ "$slot" == "$selected_slot" ]] && slot_is_preflight="true"
  done
  [[ "$slot_is_preflight" == "true" ]] \
    || die "preflight selected Apify slot must belong to the nine free Apify slots"
  for slot in "${required_preflight_slots[@]}"; do
    found="false"
    slot_upper="$(printf '%s' "$slot" | tr '[:lower:]' '[:upper:]')"
    expected_env="APIFY_${slot_upper}_API_TOKEN"
    for entry in "${secret_ref_entries[@]}"; do
      [[ "${entry%%|*}" == "$expected_env" ]] && found="true"
    done
      [[ "$found" == "true" ]] \
      || die "preflight requires an exact numeric Apify Secret Manager ref for $slot"
  done
  apify_entry_count=0
  for entry in "${secret_ref_entries[@]}"; do
    [[ "${entry%%|*}" == APIFY_*_API_TOKEN ]] || continue
    apify_entry_count=$((apify_entry_count + 1))
    expected_slot="$(printf '%s' "${entry%%|*}" | sed -E 's/^APIFY_(.*)_API_TOKEN$/\1/' | tr '[:upper:]' '[:lower:]')"
    [[ ",${preflight_slots}," == *",${expected_slot},"* ]] \
      || die "preflight cannot carry an Apify ref outside the nine free Apify slots"
  done
  [[ "$apify_entry_count" == "9" ]] \
    || die "preflight must carry exactly nine Apify refs: $PREFLIGHT_APIFY_API_TOKEN_SLOTS_VALUE"
else
  # Paid V2 can resume frozen policy cohorts on every historical credential slot.  Requiring
  # the complete ten-slot inventory here keeps release/recovery from depending on a selected
  # slot only; the ordinary production relationship policy still selects secondary at runtime.
  for slot in "${APIFY_SLOTS[@]}"; do
    found="false"
    slot_upper="$(printf '%s' "$slot" | tr '[:lower:]' '[:upper:]')"
    expected_env="APIFY_${slot_upper}_API_TOKEN"
    for entry in "${secret_ref_entries[@]}"; do
      [[ "${entry%%|*}" == "$expected_env" ]] && found="true"
    done
    [[ "$found" == "true" ]] \
      || die "paid worker requires an exact numeric Apify Secret Manager ref for every slot ($slot)"
  done
  apify_entry_count=0
  for entry in "${secret_ref_entries[@]}"; do
    [[ "${entry%%|*}" == APIFY_*_API_TOKEN ]] || continue
    apify_entry_count=$((apify_entry_count + 1))
  done
  [[ "$apify_entry_count" == "10" ]] \
    || die "paid worker must carry exactly ten Apify refs"
fi

secret_assignments=""
for entry in "${secret_ref_entries[@]}"; do
  secret_env="${entry%%|*}"
  remainder="${entry#*|}"
  secret_id="${remainder%%|*}"
  secret_version="${remainder#*|}"
  assignment="$secret_env=$secret_id:$secret_version"
  if [[ -n "$secret_assignments" ]]; then secret_assignments="$secret_assignments,"; fi
  secret_assignments="$secret_assignments$assignment"
done

allowed_invoker_members_json="$(printf '%s\n' \
  "serviceAccount:$task_sa" "serviceAccount:$maintenance" \
  | jq -Rsc 'split("\n") | map(select(length > 0)) | unique | sort')"

iam_policy_file=""
deploy_lock_payload_file=""
deploy_lock_url=""
deploy_lock_generation=""
deploy_lock_acquired="false"
rollback_armed="false"
previous_traffic_projection='[]'
previous_traffic_spec=''
staged_revision=''
cleanup() {
  local cleanup_status=0
  if [[ -n "${iam_policy_file:-}" ]]; then
    rm -f -- "$iam_policy_file"
    iam_policy_file=""
  fi
  if [[ -n "${deploy_lock_payload_file:-}" ]]; then
    rm -f -- "$deploy_lock_payload_file"
    deploy_lock_payload_file=""
  fi
  if [[ "$deploy_lock_acquired" == "true" ]]; then
    if ! gcloud storage rm "$deploy_lock_url" \
      "--if-generation-match=$deploy_lock_generation" --quiet >/dev/null 2>&1; then
      printf 'critical: deploy lock release failed; inspect %s before manual removal\n' "$deploy_lock_url" >&2
      cleanup_status=1
    else
      deploy_lock_acquired="false"
    fi
  fi
  return "$cleanup_status"
}

rollback_live_traffic() {
  [[ "$rollback_armed" == "true" ]] || return 0
  [[ -n "$previous_traffic_spec" ]] || {
    printf 'critical: no prior traffic allocation was captured; refusing implicit rollback\n' >&2
    return 1
  }
  local current_json
  local current_projection
  local staged_projection
  current_json="$(gcloud run services describe "$service" \
    "--project=$project" "--region=$region" '--format=json' 2>/dev/null)" \
    || { printf 'critical: could not observe service before rollback\n' >&2; return 1; }
  current_projection="$(traffic_projection "$current_json")" || return 1
  staged_projection="$(jq -cn --arg revision "$staged_revision" '[{revisionName:$revision,percent:100}]')"
  # A rollback is ownership-safe: another deploy must not be overwritten.  We
  # only accept the captured allocation or the exact staged single revision.
  if [[ "$current_projection" != "$previous_traffic_projection" \
     && "$current_projection" != "$staged_projection" ]]; then
    printf 'critical: refusing stale rollback because live traffic is owned by another revision\n' >&2
    return 1
  fi
  gcloud run services update-traffic "$service" \
    "--project=$project" "--region=$region" \
    "--to-revisions=$previous_traffic_spec" --quiet >/dev/null \
    || { printf 'critical: exact previous traffic rollback failed\n' >&2; return 1; }
  current_json="$(gcloud run services describe "$service" \
    "--project=$project" "--region=$region" '--format=json' 2>/dev/null)" \
    || { printf 'critical: could not observe service after rollback\n' >&2; return 1; }
  current_projection="$(traffic_projection "$current_json")" || return 1
  [[ "$current_projection" == "$previous_traffic_projection" ]] \
    || { printf 'critical: rollback traffic does not match the captured allocation\n' >&2; return 1; }
  printf 'rollback verified: restored exact pre-deploy traffic allocation\n' >&2
  rollback_armed="false"
}

on_exit() {
  local status="$?"
  trap - EXIT
  if [[ "$status" != "0" && "$rollback_armed" == "true" ]]; then
    rollback_live_traffic \
      || printf 'critical: automatic rollback could not be verified; inspect service traffic before retrying\n' >&2
  fi
  local cleanup_status=0
  cleanup || cleanup_status="$?"
  if [[ "$status" == "0" && "$cleanup_status" != "0" ]]; then
    status="$cleanup_status"
  fi
  exit "$status"
}
trap on_exit EXIT

deploy_args=(
  run deploy "$service"
  "--project=$project"
  "--region=$region"
  "--source=$source_dir"
  "--service-account=$runtime"
  '--execution-environment=gen2'
  '--concurrency=1'
  "--max-instances=$max_instances"
  '--min-instances=0'
  '--timeout=600s'
  "--cpu=$worker_cpu"
  "--memory=$worker_memory"
  '--no-allow-unauthenticated'
  '--ingress=all'
  '--cpu-throttling'
  "--env-vars-file=$env_file"
  "--build-env-vars-file=$build_env_file"
  "--build-service-account=projects/$project/serviceAccounts/$build_service_account"
  "--set-secrets=$secret_assignments"
  "--update-labels=analysis-workload-role=$role,analysis-capacity-stage=$stage,$PROVENANCE_LABEL_KEY=$source_sha"
  '--quiet'
)
if [[ "$stage" != "bootstrap" ]]; then
  # Active revisions are staged with no traffic.  The authoritative readiness
  # barrier is checked immediately before promotion below.
  deploy_args+=( '--no-traffic' )
fi

if [[ "$mode" == "dry-run" ]]; then
  print_command gcloud "${deploy_args[@]}"
  printf 'plan: %s worker source=%s runtime-manifest=%s build-manifest=%s build-service-account=%s\n' \
    "$role" "$source_dir" "$env_file" "$build_env_file" "$build_service_account"
  printf 'plan: queue=%s target=%s audience=%s task=%s enqueuer=%s runtime=%s max-instances=%s\n' \
    "$queue" "$target" "$audience" "$task_sa" "$enqueuer" "$runtime" "$max_instances"
  printf 'plan: validate canonical status URL, serving revision/traffic, role gates, scaling, exact numeric secret refs, and private IAM\n'
  printf 'dry-run complete: no remote service was observed or changed\n'
  exit 0
fi

command -v gcloud >/dev/null 2>&1 || die "gcloud is required for --check/--apply"

service_json=""
service_iam_json=""
env_value() {
  local key="$1"
  jq -r --arg key "$key" \
    '[.spec.template.spec.containers[]?.env[]? | select(.name == $key) | .value][0] // empty' \
    <<<"$service_json"
}

# Cloud Run represents the attached runtime identity in the service/revision
# spec, not as a container environment variable.  Keep the role-specific
# manifest alias bound to that exact control-plane field at verification time.
runtime_identity_value() {
  local config="$1"
  jq -r '.spec.template.spec.serviceAccountName // .spec.serviceAccountName // empty' \
    <<<"$config"
}

observed_manifest_value() {
  local key="$1"
  if [[ "$key" == "$runtime_var" ]]; then
    runtime_identity_value "$service_json"
  else
    env_value "$key"
  fi
}

is_result_image_key() {
  [[ "$1" == ANALYSIS_V2_RESULT_IMAGES_ENABLED || "$1" == ANALYSIS_V2_RESULT_IMAGE_* ]]
}

verify_result_image_environment() {
  local config="$1"
  local predeploy="${2:-false}"
  # Only predeploy can add the enabled contract to a clean OFF runtime.
  # Match all image settings as a set so omitted keys, plaintext refs, and
  # duplicates fail closed even if no image key appears in the input manifest.
  jq -e --argjson expected "$expected_result_image_env" --arg predeploy "$predeploy" '
    (.spec.template.spec.containers // .spec.containers) as $containers
    | select($containers[0].env | type == "array" and length > 0)
    | ([$containers[]?.env[]?
        | select(.name == "ANALYSIS_V2_RESULT_IMAGES_ENABLED" or (.name | startswith("ANALYSIS_V2_RESULT_IMAGE_")))
        | if (.valueFrom.secretKeyRef.key? | type) == "number"
          then .valueFrom.secretKeyRef.key |= tostring else . end
      ] | sort_by(.name)) as $observed
    | $observed == $expected
      or (($observed == [] or $observed == [{name: "ANALYSIS_V2_RESULT_IMAGES_ENABLED", value: "false"}])
          and ($predeploy == "true" or $expected == []))
  ' <<<"$config" >/dev/null
}

canonical_service_url() {
  jq -r '(.status.url // .status.uri // empty)' <<<"$service_json"
}

traffic_projection() {
  local config="$1"
  jq -c '
    [.status.traffic[]?
      | select((.percent // 0) | tonumber > 0)
      | {revisionName: (.revisionName // ""), percent: ((.percent // 0) | tonumber)}]
    | sort_by(.revisionName)
  ' <<<"$config"
}

traffic_revision_spec() {
  local config="$1"
  jq -r '
    [.status.traffic[]?
      | select((.percent // 0) | tonumber > 0)
      | "\(.revisionName)=\((.percent // 0) | tonumber)"]
    | join(",")
  ' <<<"$config"
}

observe_deploy_lock() {
  local attempt
  local generation
  local owner
  for attempt in 1 2 3; do
    generation="$(gcloud storage objects describe "$deploy_lock_url" \
      '--format=value(generation)' 2>/dev/null || true)"
    if [[ "$generation" =~ ^[1-9][0-9]*$ ]]; then
      owner="$(gcloud storage cat "$deploy_lock_url#$generation" 2>/dev/null || true)"
      if [[ -n "$owner" ]]; then
        printf '%s\t%s\n' "$generation" "$owner"
        return 0
      fi
    fi
    [[ "$attempt" == 3 ]] || sleep "$attempt"
  done
  return 1
}

acquire_deploy_lock() {
  local payload
  local owner_token
  local observed
  local observed_generation
  local observed_owner
  deploy_lock_url="gs://$deploy_lock_bucket/$project/$region/$service.lock"
  deploy_lock_payload_file="$(mktemp "${TMPDIR:-/tmp}/analysis-capacity-deploy-lock.XXXXXX")"
  owner_token="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(16).toString("hex"))')" \
    || die "could not generate the deploy-lock owner token"
  payload="$source_sha $owner_token"
  printf '%s\n' "$payload" >"$deploy_lock_payload_file"
  if ! gcloud storage cp "$deploy_lock_payload_file" "$deploy_lock_url" \
    --if-generation-match=0 --quiet >/dev/null 2>&1; then
    log "deploy lock create response was not successful; observing the generation owner"
  fi
  observed="$(observe_deploy_lock)" \
    || die "deploy lock ownership was not observable after bounded retries"
  observed_generation="${observed%%$'\t'*}"
  observed_owner="${observed#*$'\t'}"
  [[ "$observed_owner" == "$payload" ]] \
    || die "another deployment owns the generation-bound deploy lock (owner length ${#observed_owner}, expected ${#payload})"
  deploy_lock_generation="$observed_generation"
  deploy_lock_acquired="true"
  log "acquired generation-bound deploy lock for $service"
}

number_annotation() {
  local key="$1"
  jq -r --arg key "$key" \
    '(.spec.template.metadata.annotations[$key] // "") | tostring' <<<"$service_json"
}

service_exists() {
  gcloud run services describe "$service" \
    "--project=$project" "--region=$region" '--format=json' >/dev/null 2>&1
}

verify_paid_bootstrap_service_absent() {
  local services
  services="$(gcloud run services list \
    "--project=$project" "--region=$region" "--filter=metadata.name=$service" \
    '--format=json' 2>/dev/null)" \
    || die "paid Cloud Run service lookup failed; cannot establish bootstrap absence"
  jq -e '. == []' <<<"$services" >/dev/null \
    || die "paid Cloud Run service was not verified absent; refusing bootstrap redeployment"
}

verify_service_iam() {
  jq -e --argjson expected "$allowed_invoker_members_json" '
    ([.bindings[]? | select(.role == "roles/run.invoker")] as $invokers
      | ($invokers | length) == 1
      and ($invokers[0].condition? == null)
      and (($invokers[0].members | sort) == ($expected | sort))
      and ([$invokers[].members[]?]
        | all(. != "allUsers" and . != "allAuthenticatedUsers")))
  ' <<<"$service_iam_json" >/dev/null
}

verify_active_queue_oidc_contract() {
  [[ "${contract_stage:-$stage}" != "bootstrap" ]] || return 0
  local queue_tasks
  local task_count
  local role_label="$role"
  local runtime_fingerprint_verified="false"
  if [[ "$role" == "preflight" ]]; then
    runtime_fingerprint_verified="$preflight_runtime_fingerprint_verified"
  else
    runtime_fingerprint_verified="$paid_runtime_fingerprint_verified"
  fi
  queue_tasks="$(gcloud tasks list \
    "--queue=$queue" \
    "--project=$project" \
    "--location=$location" \
    '--format=json')" \
    || die "$role_label queue OIDC evidence could not be observed"
  task_count="$(jq -er 'if type == "array" then length else error("not-array") end' <<<"$queue_tasks" 2>/dev/null)" \
    || die "$role_label queue OIDC evidence is malformed"
  if [[ "$task_count" == "0" ]]; then
    [[ "$runtime_fingerprint_verified" == 'true' ]] \
      || die "empty $role_label queue requires active Vercel producer fingerprint evidence"
    log "verified: empty $role_label queue is covered by active Vercel producer fingerprint evidence"
    return 0
  fi
  jq -e \
    --arg task "$task_sa" \
    --arg target "$target" \
    --arg audience "${audience%/}" '
      type == "array"
      and length > 0
      and all(.[];
        (.httpRequest.url // "") == $target
        and (.httpRequest.oidcToken.serviceAccountEmail // "") == $task
        and (((.httpRequest.oidcToken.audience // "") | rtrimstr("/")) == $audience)
      )
    ' <<<"$queue_tasks" >/dev/null 2>&1 \
    || die "$role_label queue task OIDC contract is missing or drifted"
  log "verified: $role_label queue task OIDC identity, target, and audience agree"
}

write_exact_service_iam_policy() {
  local file="$1"
  jq --argjson expected "$allowed_invoker_members_json" '
    .bindings = ((.bindings // [])
      | map(select(.role != "roles/run.invoker"))
      + [{"role": "roles/run.invoker", "members": $expected}])
  ' <<<"$service_iam_json" >"$file"
}

verify_secret_ref() {
  local env_name="$1"
  local secret_name="$2"
  local version="$3"
  jq -e --arg env_name "$env_name" --arg secret_name "$secret_name" --arg version "$version" '
    [.spec.template.spec.containers[]?.env[]? | select(.name == $env_name)] as $entries
    | ($entries | length) == 1
    and ($entries[0] | has("value") | not)
    and ($entries[0].valueFrom.secretKeyRef.name == $secret_name)
    and (($entries[0].valueFrom.secretKeyRef.key | tostring) == $version)
  ' <<<"$service_json" >/dev/null
}

preflight_legacy_secret_refs_are_exact() {
  local observed_refs
  local expected_refs
  observed_refs="$(jq -c '
    [ .spec.template.spec.containers[]?.env[]?
      | select(.name | test("^(APIFY_[A-Z]+_API_TOKEN|SUPABASE_SERVICE_ROLE_KEY|IMAGE_PROXY_SIGNING_SECRET|ANALYSIS_V2_(PREFLIGHT_IDENTITY|GENDER_ROUTING)_HMAC_SECRET)$"))
      | {
          name: .name,
          secret: (.valueFrom.secretKeyRef.name // ""),
          version: ((.valueFrom.secretKeyRef.key // "") | tostring),
          plaintext: (if has("value") then (.value | tostring) else "" end)
        }
    ] | sort_by(.name)
  ' <<<"$service_json")" || return 1
  expected_refs="$(jq -cn \
    --arg supabase "$SUPABASE_SECRET_ID" \
    --arg image "$IMAGE_SIGNING_SECRET_ID" \
    --arg identity "$PREFLIGHT_IDENTITY_HMAC_SECRET_ID" \
    --arg gender "$GENDER_ROUTING_HMAC_SECRET_ID" '
    [
      {name:"APIFY_PRIMARY_API_TOKEN", secret:"ai-baram-v2-apify-primary", version:"3", plaintext:""},
      {name:"APIFY_QUINARY_API_TOKEN", secret:"ai-baram-v2-apify-quinary", version:"1", plaintext:""},
      {name:"APIFY_SENARY_API_TOKEN", secret:"ai-baram-v2-apify-senary", version:"1", plaintext:""},
      {name:"SUPABASE_SERVICE_ROLE_KEY", secret:$supabase, version:"1", plaintext:""},
      {name:"IMAGE_PROXY_SIGNING_SECRET", secret:$image, version:"1", plaintext:""},
      {name:"ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET", secret:$identity, version:"1", plaintext:""},
      {name:"ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET", secret:$gender, version:"1", plaintext:""}
    ] | sort_by(.name)
  ')"
  [[ "$observed_refs" == "$expected_refs" ]]
}

preflight_secret_ref_roll_forward_desired_set_is_exact() {
  [[ "${observed_source_sha:-}" == "$PREFLIGHT_INITIAL_PREDEPLOY_OLD_SOURCE_SHA" \
     && "${preflight_slots:-}" == "$PREFLIGHT_APIFY_API_TOKEN_SLOTS_VALUE" \
     && "$selected_slot" == "primary" \
     && "$apify_secret_version" == "3" \
     && "$supabase_secret_version" == "1" \
     && "$image_signing_secret_version" == "1" \
     && "$identity_hmac_secret_version" == "1" \
     && "$gender_hmac_secret_version" == "1" ]] || return 1
  [[ "$additional_refs" == "tertiary:1,quaternary:1,quinary:1,senary:1,septenary:1,octonary:1,nonary:1,tenth:1" ]]
}

preflight_secret_ref_roll_forward_is_exact() {
  preflight_secret_ref_roll_forward_desired_set_is_exact \
    && preflight_legacy_secret_refs_are_exact
}

paid_legacy_secret_refs_are_exact() {
  local observed_refs
  local expected_refs
  observed_refs="$(jq -c '
    [ .spec.template.spec.containers[]?.env[]?
      | select(.name | startswith("ANALYSIS_V2_RESULT_IMAGE_") | not)
      | select(
          (.name | test("^(APIFY_[A-Z_]+_API_TOKEN|SUPABASE_SERVICE_ROLE_KEY|IMAGE_PROXY_SIGNING_SECRET|ANALYSIS_V2_(PREFLIGHT_IDENTITY|GENDER_ROUTING)_HMAC_SECRET)$"))
          or (.valueFrom.secretKeyRef? != null)
        )
      | {
          name: .name,
          secret: (.valueFrom.secretKeyRef.name // ""),
          version: ((.valueFrom.secretKeyRef.key // "") | tostring),
          plaintext: (if has("value") then (.value | tostring) else "" end)
        }
    ] | sort_by(.name)
  ' <<<"$service_json")" || return 1
  expected_refs="$(jq -cn \
    --arg supabase "$SUPABASE_SECRET_ID" \
    --arg image "$IMAGE_SIGNING_SECRET_ID" \
    --arg identity "$PREFLIGHT_IDENTITY_HMAC_SECRET_ID" \
    --arg gender "$GENDER_ROUTING_HMAC_SECRET_ID" '
    [
      {name:"APIFY_PRIMARY_API_TOKEN", secret:"ai-baram-v2-apify-primary", version:"3", plaintext:""},
      {name:"APIFY_SECONDARY_API_TOKEN", secret:"ai-baram-v2-apify-secondary", version:"4", plaintext:""},
      {name:"APIFY_TERTIARY_API_TOKEN", secret:"ai-baram-v2-apify-tertiary", version:"1", plaintext:""},
      {name:"APIFY_QUATERNARY_API_TOKEN", secret:"ai-baram-v2-apify-quaternary", version:"1", plaintext:""},
      {name:"APIFY_QUINARY_API_TOKEN", secret:"ai-baram-v2-apify-quinary", version:"1", plaintext:""},
      {name:"APIFY_SENARY_API_TOKEN", secret:"ai-baram-v2-apify-senary", version:"1", plaintext:""},
      {name:"APIFY_SEPTENARY_API_TOKEN", secret:"ai-baram-v2-apify-septenary", version:"1", plaintext:""},
      {name:"APIFY_TENTH_API_TOKEN", secret:"ai-baram-v2-apify-tenth", version:"1", plaintext:""},
      {name:"SUPABASE_SERVICE_ROLE_KEY", secret:$supabase, version:"1", plaintext:""},
      {name:"IMAGE_PROXY_SIGNING_SECRET", secret:$image, version:"1", plaintext:""},
      {name:"ANALYSIS_V2_PREFLIGHT_IDENTITY_HMAC_SECRET", secret:$identity, version:"1", plaintext:""},
      {name:"ANALYSIS_V2_GENDER_ROUTING_HMAC_SECRET", secret:$gender, version:"1", plaintext:""}
    ] | sort_by(.name)
  ')"
  [[ "$observed_refs" == "$expected_refs" ]]
}

paid_secret_ref_roll_forward_desired_set_is_exact() {
  [[ "${observed_source_sha:-}" == "$PAID_INITIAL_PREDEPLOY_OLD_SOURCE_SHA" \
     && "$role" == "paid" \
     && "$stage" == "initial" \
     && "$contract_stage" == "initial" \
     && "$selected_slot" == "secondary" \
     && "$apify_secret_version" == "4" \
     && "$supabase_secret_version" == "1" \
     && "$image_signing_secret_version" == "1" \
     && "$identity_hmac_secret_version" == "1" \
     && "$gender_hmac_secret_version" == "1" ]] || return 1
  [[ "$additional_refs" == "primary:3,tertiary:1,quaternary:1,quinary:1,senary:1,septenary:1,octonary:1,nonary:1,tenth:1" ]]
}

paid_secret_ref_roll_forward_is_exact() {
  paid_secret_ref_roll_forward_desired_set_is_exact \
    && paid_legacy_secret_refs_are_exact
}

verify_traffic_revision() {
  local latest_ready
  latest_ready="$(jq -r '.status.latestReadyRevisionName // empty' <<<"$service_json")"
  [[ -n "$latest_ready" ]] || die "Cloud Run service has no latest ready revision"
  jq -e --arg latest "$latest_ready" '
    ([.status.traffic[]? | select((.percent | tonumber) == 100)] | length) == 1
    and ([.status.traffic[]? | select((.percent | tonumber) == 100)][0].revisionName == $latest)
  ' <<<"$service_json" >/dev/null \
    || die "Cloud Run traffic is not serving the latest ready revision at 100 percent"
}

describe_cloud_run_revision() {
  gcloud run revisions describe "$1" \
    "--project=$project" "--region=$region" '--format=json'
}

ready_revision_belongs_to_service() {
  local revision="$1"
  local revision_json="$2"
  jq -e --arg expected_revision "$revision" --arg expected_service "$service" '
    .metadata.name == $expected_revision
    and (
      (.metadata.labels["serving.knative.dev/service"] // "")
        == $expected_service
      or (.metadata.labels["run.googleapis.com/service"] // "")
        == $expected_service
      or ([.metadata.ownerReferences[]?.name] | index($expected_service) != null)
    )
    and ([.status.conditions[]?
      | select(.type == "Ready" and .status == "True")] | length) == 1
  ' <<<"$revision_json" >/dev/null
}

read_ready_serving_revision() {
  local revision
  local revision_json
  revision="$(jq -r '.status.latestReadyRevisionName' <<<"$service_json")"
  revision_json="$(describe_cloud_run_revision "$revision")" \
    || die "Cloud Run serving revision could not be observed"
  ready_revision_belongs_to_service "$revision" "$revision_json" \
    || die "Cloud Run requires the exact Ready serving revision"
  printf '%s\n' "$revision_json"
}

verify_gemini_provider_environment() {
  local config="$1"
  jq -e --arg provider "$gemini_provider" --arg secret "$MONOGPT_SECRET_ID" \
    --arg version "$monogpt_secret_version" '
    (.spec.containers[0].env // .spec.template.spec.containers[0].env) as $env
    | [$env[]? | select(.name == "ANALYSIS_GEMINI_PROVIDER")] as $routes
    | [$env[]? | select(.name == "ANALYSIS_MONOGPT_OPENROUTER_KEY")] as $refs
    | (($env | type) == "array")
      and (($routes | length) <= 1)
      and (if ($routes | length) == 0 then $provider == "vertex"
           else $routes[0].value == $provider and ($routes[0] | has("valueFrom") | not)
           end)
      and (if $provider == "monogpt" then
             (($refs | length) == 1)
             and ($refs[0] | has("value") | not)
             and ($refs[0].valueFrom.secretKeyRef.name == $secret)
             and (($refs[0].valueFrom.secretKeyRef.key | tostring) == $version)
           else ($refs | length) == 0 end)
  ' <<<"$config" >/dev/null
}

verify_staged_revision() {
  local revision="$1"
  local revision_json
  revision_json="$(describe_cloud_run_revision "$revision")" \
    || die "Cloud Run staged revision could not be observed"
  ready_revision_belongs_to_service "$revision" "$revision_json" && \
    jq -e --arg source_sha "$source_sha" '
    ((.spec.containers[0].image // "") | test("@sha256:[0-9a-f]{64}$"))
    and ((.metadata.labels["analysis-v2-source-commit"] // "") == $source_sha)
  ' <<<"$revision_json" >/dev/null \
    || die "Cloud Run staged revision is not the exact Ready revision for this service"
  verify_result_image_environment "$revision_json" \
    || die "Cloud Run staged revision result image contract drifted"
  verify_gemini_provider_environment "$revision_json" \
    || die "Cloud Run staged revision Gemini provider contract drifted"
  local revision_env_value
  revision_env_value() {
    local key="$1"
    jq -r --arg key "$key" \
      '[.spec.containers[]?.env[]? | select(.name == $key) | .value][0] // empty' \
      <<<"$revision_json"
  }
  local revision_manifest_value
  revision_manifest_value() {
    local key="$1"
    if [[ "$key" == "$runtime_var" ]]; then
      runtime_identity_value "$revision_json"
    else
      revision_env_value "$key"
    fi
  }
  local revision_secret_ref
  revision_secret_ref() {
    local env_name="$1"
    local secret_name="$2"
    local version="$3"
    jq -e --arg env_name "$env_name" --arg secret_name "$secret_name" --arg version "$version" '
      [.spec.containers[]?.env[]? | select(.name == $env_name)] as $entries
      | ($entries | length) == 1
      and ($entries[0] | has("value") | not)
      and ($entries[0].valueFrom.secretKeyRef.name == $secret_name)
      and (($entries[0].valueFrom.secretKeyRef.key | tostring) == $version)
    ' <<<"$revision_json" >/dev/null
  }
  while IFS= read -r key; do
    if is_result_image_key "$key"; then continue; fi
    expected_value="$(manifest_value "$env_file" "$key")"
    [[ "$(revision_manifest_value "$key")" == "$expected_value" ]] \
      || die "Cloud Run staged revision environment drifted for $key"
  done < <(jq -r 'keys[]' "$env_file")
  [[ "$(jq -r '.spec.serviceAccountName // empty' <<<"$revision_json")" == "$runtime" ]] \
    || die "Cloud Run staged revision runtime service account drifted"
  [[ "$(jq -r '.spec.containerConcurrency // empty' <<<"$revision_json")" == "1" ]] \
    || die "Cloud Run staged revision containerConcurrency must be 1"
  [[ "$(jq -r '.spec.timeoutSeconds // .spec.timeout // empty' <<<"$revision_json")" == "600" \
     || "$(jq -r '.spec.timeoutSeconds // .spec.timeout // empty' <<<"$revision_json")" == "600s" ]] \
    || die "Cloud Run staged revision timeout must be 600s/600 seconds"
  [[ "$(jq -r '.spec.containers[0].resources.limits.cpu // empty' <<<"$revision_json")" == "$worker_cpu" ]] \
    || die "Cloud Run staged revision CPU contract drifted"
  [[ "$(jq -r '.spec.containers[0].resources.limits.memory // empty' <<<"$revision_json")" == "$worker_memory" ]] \
    || die "Cloud Run staged revision memory contract drifted"
  for entry in "${secret_ref_entries[@]}"; do
    secret_env="${entry%%|*}"
    if is_result_image_key "$secret_env"; then continue; fi
    remainder="${entry#*|}"
    secret_id="${remainder%%|*}"
    secret_version="${remainder#*|}"
    revision_secret_ref "$secret_env" "$secret_id" "$secret_version" \
      || die "Cloud Run staged revision Secret Manager ref drifted for $secret_env"
  done
}

expected_old_enqueuer_value() {
  [[ "$old_enqueuer" != "absent" ]] || return 0
  printf '%s\n' "$old_enqueuer"
}

# BSD and GNU date disagree on parsing RFC3339, so use the Node runtime this
# script already requires.  The regex runs first so a malformed value fails
# closed rather than reaching a lenient parser.
rfc3339_to_epoch() {
  local value="$1"
  [[ "$value" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.([0-9]+))?Z$ ]] \
    || return 1
  local whole_second="${BASH_REMATCH[1]}Z"
  local fraction="${BASH_REMATCH[3]:-}"
  local epoch
  # Parse only the whole-second part.  Date.parse silently truncates RFC3339
  # precision finer than milliseconds, so feeding it the fraction would treat
  # ".000000001Z" as an exact second and admit an attempt up to a millisecond
  # early.  The fraction is inspected as a string instead, at any precision.
  epoch="$(node -e '
    const parsed = Date.parse(process.argv[1]);
    if (!Number.isFinite(parsed) || parsed % 1000 !== 0) process.exit(1);
    process.stdout.write(String(parsed / 1000));
  ' "$whole_second" 2>/dev/null)" || return 1
  # Round UP: a ceiling makes the attempt look more recent, so no sub-second
  # remainder can let an attempt clear the quiescence window early.
  if [[ -n "$fraction" && "$fraction" == *[1-9]* ]]; then
    epoch=$((epoch + 1))
  fi
  printf '%s' "$epoch"
}

# The reviewed recovery job is evidence in full: a job that is PAUSED but
# reconfigured could be resumed into unreviewed behaviour at any moment, so the
# entire contract is compared, not just its state.
verify_preflight_recovery_scheduler_quiescent() {
  local expected_job_name="projects/$project/locations/$recovery_scheduler_location/jobs/$recovery_scheduler_job"
  local recovery_uri="${origin%/}/api/analysis/preflight/recover"
  local job_json
  local last_attempt
  local last_attempt_epoch
  local now
  job_json="$(gcloud scheduler jobs describe "$recovery_scheduler_job" \
    "--project=$project" \
    "--location=$recovery_scheduler_location" \
    '--format=json')" \
    || die "initial identity roll-forward recovery scheduler could not be observed"
  jq -e \
    --arg name "$expected_job_name" \
    --arg uri "$recovery_uri" \
    --arg audience "${maintenance_audience%/}" \
    --arg service_account "$maintenance" '
      (.name // "") == $name
      and (.state // "") == "PAUSED"
      and .schedule == "* * * * *"
      and .timeZone == "Etc/UTC"
      and .httpTarget.uri == $uri
      and .httpTarget.httpMethod == "POST"
      and .httpTarget.oidcToken.serviceAccountEmail == $service_account
      and .httpTarget.oidcToken.audience == $audience
      and (.httpTarget.headers["Content-Type"] // "") == "application/json"
      and (.httpTarget.body // "") == "e30="
      and .attemptDeadline == "300s"
      and ((.retryConfig.retryCount // 0) | tonumber) == 3
      and .retryConfig.maxRetryDuration == "300s"
      and .retryConfig.minBackoffDuration == "10s"
      and .retryConfig.maxBackoffDuration == "60s"
      and ((.retryConfig.maxDoublings // 0) | tonumber) == 3
    ' <<<"$job_json" >/dev/null \
    || die "initial identity roll-forward recovery scheduler must be observably PAUSED at the exact reviewed job resource and configuration"
  now="$(date -u +%s)"
  [[ "$now" =~ ^[0-9]+$ ]] \
    || die "initial identity roll-forward could not read a trustworthy wall clock"
  (( now - old_recovery_pause_epoch >= PREFLIGHT_RECOVERY_QUIESCENCE_SECONDS )) \
    || die "initial identity roll-forward requires the ${PREFLIGHT_RECOVERY_QUIESCENCE_SECONDS}s recovery scheduler quiescence window to have elapsed since the asserted pause"
  # A paused job has been observed to stop reporting lastAttemptTime seconds
  # after a real attempt, so its absence proves nothing and the aged externally
  # asserted pause above is the load-bearing evidence.  A value that IS present
  # must still be older than the same window.
  last_attempt="$(jq -r '.lastAttemptTime // empty' <<<"$job_json")"
  if [[ -n "$last_attempt" ]]; then
    last_attempt_epoch="$(rfc3339_to_epoch "$last_attempt")" \
      || die "initial identity roll-forward recovery scheduler last attempt timestamp is malformed"
    (( now - last_attempt_epoch >= PREFLIGHT_RECOVERY_QUIESCENCE_SECONDS )) \
      || die "initial identity roll-forward recovery scheduler last attempt is inside the quiescence window"
  fi
  log "verified: recovery scheduler is the exact PAUSED job and the asserted pause predates the ${PREFLIGHT_RECOVERY_QUIESCENCE_SECONDS}s quiescence window"
}

verify_target_queue_is_paused_and_empty() {
  local queue_json
  local task_json
  queue_json="$(gcloud tasks queues describe "$queue" \
    "--project=$project" \
    "--location=$location" \
    '--format=json')" \
    || die "initial identity roll-forward target queue could not be observed"
  # A suffix match would accept an identically named queue in another project or
  # region, so the observed queue must be the full resource identity.
  jq -e --arg expected "projects/$project/locations/$location/queues/$queue" '
    (.name // "") == $expected
    and (.state // "") == "PAUSED"
  ' <<<"$queue_json" >/dev/null \
    || die "initial identity roll-forward requires the exact PAUSED target queue"
  task_json="$(gcloud tasks list \
    "--queue=$queue" \
    "--project=$project" \
    "--location=$location" \
    '--format=json')" \
    || die "initial identity roll-forward target queue contents could not be observed"
  jq -e 'type == "array" and length == 0' <<<"$task_json" >/dev/null \
    || die "initial identity roll-forward requires an empty target queue"
  log "verified: target queue $queue is paused and observably empty"
}

# The reconcile replaces the roles/run.invoker binding wholesale, so the binding
# it replaces must first be proven to be exactly the reviewed prior state: one
# unconditioned binding holding exactly the asserted prior task caller and the
# unchanged current maintenance caller.
initial_identity_prior_invoker_binding_is_exact() {
  local policy_json="$1"
  local expected_prior_members_json
  expected_prior_members_json="$(printf '%s\n' \
    "serviceAccount:$old_task_sa" "serviceAccount:$maintenance" \
    | jq -Rsc 'split("\n") | map(select(length > 0)) | sort')"
  jq -e --argjson expected "$expected_prior_members_json" '
    [.bindings[]? | select(.role == "roles/run.invoker")] as $invokers
    | ($invokers | length) == 1
    and ($invokers[0].condition? == null)
    and ((($invokers[0].members // []) | sort) == ($expected | sort))
  ' <<<"$policy_json" >/dev/null
}

verify_initial_identity_roll_forward_prior_iam() {
  local prior_iam_json
  prior_iam_json="$(gcloud run services get-iam-policy "$service" \
    "--project=$project" "--region=$region" '--format=json')" \
    || die "initial identity roll-forward prior invoker binding could not be observed"
  initial_identity_prior_invoker_binding_is_exact "$prior_iam_json" \
    || die "initial identity roll-forward requires the exact reviewed prior invoker binding: one unconditioned roles/run.invoker holding exactly the asserted prior task caller and the current maintenance caller"
  log "verified: prior invoker binding holds exactly the asserted prior caller and the current maintenance caller"
}

# The exact prior Cloud Run state this run owns.  Applied to the snapshot that
# was fully validated and again to the latest read at the mutation barrier.
initial_identity_service_state_is_exact() {
  local config="$1"
  local expected_old_enqueuer
  expected_old_enqueuer="$(expected_old_enqueuer_value)"
  [[ "$(jq -r '.metadata.resourceVersion // empty' <<<"$config")" \
     == "$initial_identity_resource_version" ]] || return 1
  [[ "$(jq -r '.metadata.generation // empty' <<<"$config")" \
     == "$initial_identity_generation" ]] || return 1
  [[ "$(jq -r --arg key "$PROVENANCE_LABEL_KEY" '.metadata.labels[$key] // empty' <<<"$config")" \
     == "$old_source_sha_assertion" ]] || return 1
  [[ "$(jq -r --arg key "$task_sa_var" \
       '[.spec.template.spec.containers[]?.env[]? | select(.name == $key) | .value][0] // empty' \
       <<<"$config")" == "$old_task_sa" ]] || return 1
  [[ "$(jq -r --arg key "$enqueuer_var" \
       '[.spec.template.spec.containers[]?.env[]? | select(.name == $key) | .value][0] // empty' \
       <<<"$config")" == "$expected_old_enqueuer" ]] || return 1
  [[ "$(runtime_identity_value "$config")" == "$old_runtime" ]] || return 1
  [[ "$(traffic_projection "$config")" == "$initial_identity_traffic_projection" ]] || return 1
}

iam_policies_match_modulo_etag() {
  jq -e -n --argjson observed "$1" --argjson intended "$2" '
    def normalize:
      del(.etag)
      | .bindings = ((.bindings // [])
          | map(.members = ((.members // []) | sort))
          | sort_by([.role, ((.members // []) | join(","))]));
    ($observed | normalize) == ($intended | normalize)
    and (($observed.etag // "") | length) > 0
  ' >/dev/null
}

# One dedicated barrier immediately before the single set-iam-policy call.  A
# read-then-write gap is exactly where an out-of-band change slips through, so
# every external precondition is re-proven against the latest observable state
# and the write is fenced by the etag from that same latest policy read.
initial_identity_roll_forward_final_mutation_barrier() {
  local latest_service_json
  local latest_iam_json
  local latest_etag
  local intended_policy
  local observed_policy_json
  verify_target_queue_is_paused_and_empty
  verify_preflight_recovery_scheduler_quiescent
  verify_vercel_public_deployment
  latest_service_json="$(gcloud run services describe "$service" \
    "--project=$project" "--region=$region" '--format=json')" \
    || die "initial identity roll-forward could not re-observe the Cloud Run service at the identity mutation barrier"
  initial_identity_service_state_is_exact "$latest_service_json" \
    || die "initial identity roll-forward Cloud Run service changed between verification and the identity mutation barrier"
  latest_iam_json="$(gcloud run services get-iam-policy "$service" \
    "--project=$project" "--region=$region" '--format=json')" \
    || die "initial identity roll-forward could not re-observe the service IAM policy at the identity mutation barrier"
  latest_etag="$(jq -r '.etag // empty' <<<"$latest_iam_json")"
  [[ -n "$latest_etag" ]] \
    || die "initial identity roll-forward requires the latest IAM policy to carry a non-empty etag for optimistic concurrency"
  # An invoker binding that independently became the desired binding is not
  # success: the transition would no longer be causally guarded by this run.
  initial_identity_prior_invoker_binding_is_exact "$latest_iam_json" \
    || die "initial identity roll-forward requires the exact reviewed prior invoker binding on the latest policy at the identity mutation barrier"
  iam_policy_file="$(mktemp "${TMPDIR:-/tmp}/analysis-capacity-run-iam.XXXXXX")"
  jq --argjson expected "$allowed_invoker_members_json" '
    .bindings = ((.bindings // [])
      | map(select(.role != "roles/run.invoker"))
      + [{"role": "roles/run.invoker", "members": $expected}])
  ' <<<"$latest_iam_json" >"$iam_policy_file"
  intended_policy="$(cat "$iam_policy_file")"
  # Exactly one write, no retry: a rejected conflict must re-run the whole
  # evidence sequence rather than race a concurrent policy update.
  gcloud run services set-iam-policy "$service" "$iam_policy_file" \
    "--project=$project" "--region=$region" --quiet >/dev/null \
    || die "initial identity roll-forward invoker rotation failed; no retry is attempted"
  rm -f -- "$iam_policy_file"
  iam_policy_file=""
  observed_policy_json="$(gcloud run services get-iam-policy "$service" \
    "--project=$project" "--region=$region" '--format=json')" \
    || die "initial identity roll-forward could not re-observe the rotated IAM policy"
  iam_policies_match_modulo_etag "$observed_policy_json" "$intended_policy" \
    || die "initial identity roll-forward observed IAM policy does not match the policy this run intended"
  service_iam_json="$observed_policy_json"
  verify_service_iam \
    || die "initial identity roll-forward rotated invoker IAM was not exactly private after the write"
  log "verified: rotated invoker policy written exactly once against the latest etag and read back unchanged"
}

# The complete precondition set for an initial-stage identity rotation.  It runs
# before the contract verification that may reconcile IAM and before any deploy,
# so no service, IAM, or deploy mutation can precede the prior-state, queue,
# scheduler, IAM, and producer evidence.  (The generation-bound GCS deploy lock
# is acquired earlier; it is this run's mutual-exclusion token, not a change to
# the service, its IAM, or its revisions.)
verify_initial_identity_roll_forward_preconditions() {
  local observed_task
  local observed_enqueuer
  local observed_runtime
  local observed_label_sha
  local expected_old_enqueuer
  expected_old_enqueuer="$(expected_old_enqueuer_value)"
  observed_task="$(env_value "$task_sa_var")"
  observed_enqueuer="$(env_value "$enqueuer_var")"
  observed_runtime="$(runtime_identity_value "$service_json")"
  observed_label_sha="$(jq -r --arg key "$PROVENANCE_LABEL_KEY" \
    '.metadata.labels[$key] // empty' <<<"$service_json")"
  [[ "$observed_task" == "$old_task_sa" ]] \
    || die "initial identity roll-forward prior task identity assertion does not match the observed service"
  [[ "$observed_enqueuer" == "$expected_old_enqueuer" ]] \
    || die "initial identity roll-forward prior enqueuer identity assertion does not match the observed service"
  [[ "$observed_runtime" == "$old_runtime" ]] \
    || die "initial identity roll-forward prior runtime identity assertion does not match the observed service"
  [[ "$observed_label_sha" == "$old_source_sha_assertion" ]] \
    || die "initial identity roll-forward prior source SHA assertion does not match the observed service"
  # Own the exact Cloud Run revision of the prior state so the mutation barrier
  # can prove nothing changed underneath this run.
  initial_identity_resource_version="$(jq -r '.metadata.resourceVersion // empty' <<<"$service_json")"
  initial_identity_generation="$(jq -r '.metadata.generation // empty' <<<"$service_json")"
  initial_identity_traffic_projection="$(traffic_projection "$service_json")"
  [[ -n "$initial_identity_resource_version" ]] \
    || die "initial identity roll-forward requires an observable Cloud Run metadata.resourceVersion"
  # A missing or non-positive generation would make the barrier comparison
  # vacuous, so require a real positive integer rather than comparing blanks.
  [[ "$initial_identity_generation" =~ ^[1-9][0-9]*$ ]] \
    || die "initial identity roll-forward requires an observable positive Cloud Run metadata.generation"
  verify_target_queue_is_paused_and_empty
  # A PAUSED queue still accepts createTask and the serving recovery endpoint
  # enqueues with the OLD caller, so an ENABLED recovery scheduler can refill
  # the queue after it was observed empty.
  verify_preflight_recovery_scheduler_quiescent
  # The invoker binding this run is about to replace is itself reviewed prior
  # state.  Prove it before set-iam-policy can widen or narrow anything.
  verify_initial_identity_roll_forward_prior_iam
  # The complete published Vercel evidence chain - selected READY production
  # deployment SHA, exact alias/origin binding, next-deploy env metadata, and
  # the active producer fingerprint - must already agree with the desired
  # caller/target/audience before the worker adopts it.
  verify_vercel_public_deployment
  log "verified: initial identity roll-forward preconditions before any service, IAM, or deploy mutation (the generation-bound deploy lock is acquired earlier)"
}

initial_identity_roll_forward_value_is_allowed() {
  local key="$1"
  local observed="$2"
  local expected="$3"
  local expected_old_enqueuer
  expected_old_enqueuer="$(expected_old_enqueuer_value)"
  case "$key" in
    "$task_sa_var")
      [[ "$observed" == "$old_task_sa" && "$expected" == "$task_sa" ]]
      ;;
    "$enqueuer_var")
      [[ "$observed" == "$expected_old_enqueuer" && "$expected" == "$enqueuer" ]]
      ;;
    "$runtime_var")
      [[ "$observed" == "$old_runtime" && "$expected" == "$runtime" ]]
      ;;
    *)
      return 1
      ;;
  esac
}

bootstrap_initial_transition_value_is_allowed() {
  local key="$1"
  local observed="$2"
  local expected="$3"
  case "$key" in
    ANALYSIS_CAPACITY_STAGE)
      [[ "$observed" == "bootstrap" && "$expected" == "initial" ]]
      ;;
    ANALYSIS_CAPACITY_LEGACY_FREEZE_MODE)
      [[ "$observed" == "bootstrap" && "$expected" == "drain-and-block" ]]
      ;;
    ANALYSIS_CAPACITY_LEGACY_PRODUCERS_FROZEN|\
    ANALYSIS_CAPACITY_LEGACY_TASKS_DRAINED|\
    ANALYSIS_CAPACITY_LEGACY_TARGETS_BLOCKED|\
    ANALYSIS_CAPACITY_LEGACY_QUEUE_PAUSE_CONFIRMED|\
    ANALYSIS_CAPACITY_PUBLIC_FREEZE_ENABLED|\
    ANALYSIS_PROVIDER_ADMISSION_ENABLED)
      [[ "$observed" == "false" && "$expected" == "true" ]]
      ;;
    PREFLIGHT_TASKS_ENABLED|PREFLIGHT_TASKS_RECOVERY_ENABLED|\
    ANALYSIS_V2_TASKS_ENABLED|ANALYSIS_V2_WORKER_ENABLED|\
    ANALYSIS_V2_RECOVERY_ENABLED)
      [[ "$observed" == "false" && "$expected" == "true" ]]
      ;;
    *)
      return 1
      ;;
  esac
}

verify_service_contract() {
  # During an approved stage transition we verify the currently serving
  # revision against its observed stage before deploying the successor.  The
  # second argument allows an active revision to be checked while it is still
  # staged with no traffic.
  local contract_stage="${1:-$stage}"
  local require_traffic="${2:-true}"
  local allow_stale_bootstrap_provenance="${3:-false}"
  local allow_bootstrap_cross_role_gate_transition="${4:-false}"
  local allow_bootstrap_initial_transition_for_contract="${5:-false}"
  local allow_existing_service_predeploy_source_roll_forward="${6:-false}"
  local allow_existing_service_predeploy_preflight_slot_roll_forward="${7:-false}"
  local allow_existing_service_predeploy_preflight_secret_ref_roll_forward="${8:-false}"
  local allow_existing_service_predeploy_paid_secret_ref_roll_forward="${9:-false}"
  local allow_existing_service_predeploy_initial_identity_roll_forward="${10:-false}"
  local contract_expansion_canary="false"
  local contract_recovery_enabled="false"
  local contract_max_instances=8
  local observed_source_sha
  local observed_task_identity
  local observed_runtime_identity
  local serving_revision_json
  local source_roll_forward_observed="false"
  local preflight_secret_ref_roll_forward_observed="false"
  local paid_secret_ref_roll_forward_observed="false"
  [[ "$allow_existing_service_predeploy_source_roll_forward" == "true" \
     || "$allow_existing_service_predeploy_source_roll_forward" == "false" ]] \
    || die "invalid internal source roll-forward allowance"
  [[ "$allow_existing_service_predeploy_preflight_slot_roll_forward" == "true" \
     || "$allow_existing_service_predeploy_preflight_slot_roll_forward" == "false" ]] \
    || die "invalid internal preflight slot roll-forward allowance"
  [[ "$allow_existing_service_predeploy_preflight_secret_ref_roll_forward" == "true" \
     || "$allow_existing_service_predeploy_preflight_secret_ref_roll_forward" == "false" ]] \
    || die "invalid internal preflight Secret Manager ref roll-forward allowance"
  [[ "$allow_existing_service_predeploy_paid_secret_ref_roll_forward" == "true" \
     || "$allow_existing_service_predeploy_paid_secret_ref_roll_forward" == "false" ]] \
    || die "invalid internal paid Secret Manager ref roll-forward allowance"
  [[ "$allow_existing_service_predeploy_initial_identity_roll_forward" == "true" \
     || "$allow_existing_service_predeploy_initial_identity_roll_forward" == "false" ]] \
    || die "invalid internal initial identity roll-forward allowance"
  if [[ "$allow_existing_service_predeploy_initial_identity_roll_forward" == "true" ]]; then
    [[ "$allow_initial_identity_roll_forward" == "true" \
       && "$role" == "preflight" \
       && "$mode" == "apply" && "$mode_was_explicit" == "true" \
       && "$reconcile_iam" == "true" \
       && "$require_traffic" == "true" \
       && "$stage" == "initial" && "$contract_stage" == "initial" ]] \
      || die "initial identity roll-forward allowance is valid only for explicit initial preflight apply predeploy verification"
  fi
  if [[ "$allow_existing_service_predeploy_source_roll_forward" == "true" ]]; then
    [[ "$mode" == "apply" && "$mode_was_explicit" == "true" \
       && "$require_traffic" == "true" ]] \
      || die "source roll-forward allowance is valid only for explicit apply predeploy verification"
  fi
  if [[ "$allow_existing_service_predeploy_preflight_slot_roll_forward" == "true" ]]; then
    [[ "$allow_existing_service_predeploy_source_roll_forward" == "true" \
       && "$mode" == "apply" && "$mode_was_explicit" == "true" \
       && "$require_traffic" == "true" \
       && "$role" == "preflight" && "$stage" == "initial" \
       && "$contract_stage" == "initial" ]] \
      || die "preflight slot roll-forward allowance is valid only for explicit initial preflight apply predeploy verification"
  fi
  if [[ "$allow_existing_service_predeploy_preflight_secret_ref_roll_forward" == "true" ]]; then
    [[ "$allow_existing_service_predeploy_source_roll_forward" == "true" \
       && "$mode" == "apply" && "$mode_was_explicit" == "true" \
       && "$require_traffic" == "true" \
       && "$role" == "preflight" && "$stage" == "initial" \
       && "$contract_stage" == "initial" ]] \
      || die "preflight Secret Manager ref roll-forward allowance is valid only for explicit initial preflight apply predeploy verification"
  fi
  if [[ "$allow_existing_service_predeploy_paid_secret_ref_roll_forward" == "true" ]]; then
    [[ "$allow_existing_service_predeploy_source_roll_forward" == "true" \
       && "$mode" == "apply" && "$mode_was_explicit" == "true" \
       && "$require_traffic" == "true" \
       && "$role" == "paid" && "$stage" == "initial" \
       && "$contract_stage" == "initial" ]] \
      || die "paid Secret Manager ref roll-forward allowance is valid only for explicit initial paid apply predeploy verification"
  fi
  if [[ "$allow_bootstrap_cross_role_gate_transition" == "true" ]]; then
    [[ "$mode" == "apply" && "$role" == "preflight" && "$stage" == "bootstrap" \
       && "$contract_stage" == "bootstrap" && "$require_traffic" == "true" ]] \
      || die "bootstrap cross-role gate transition is valid only for preflight bootstrap apply"
  fi
  if [[ "$allow_bootstrap_initial_transition_for_contract" == "true" ]]; then
    [[ "$mode" == "apply" && "$mode_was_explicit" == "true" ]] \
      || die "bootstrap initial transition requires explicit --apply"
    [[ "$stage" == "initial" && "$contract_stage" == "bootstrap" \
       && "$require_traffic" == "true" ]] \
      || die "bootstrap initial transition requires target stage=initial and observed/contract stage=bootstrap"
  fi
  if [[ "$role" == "preflight" ]]; then
    contract_max_instances=32
  fi
  case "$contract_stage" in
    bootstrap)
      ;;
    initial)
      contract_recovery_enabled="true"
      ;;
    expanded)
      contract_expansion_canary="true"
      contract_recovery_enabled="true"
      if [[ "$role" == "preflight" ]]; then
        contract_max_instances=64
      else
        contract_max_instances=16
      fi
      ;;
    *)
      die "invalid observed capacity stage"
      ;;
  esac
  service_json="$(gcloud run services describe "$service" \
    "--project=$project" "--region=$region" '--format=json')" \
    || die "Cloud Run service could not be observed"
  service_iam_json="$(gcloud run services get-iam-policy "$service" \
    "--project=$project" "--region=$region" '--format=json')" \
    || die "Cloud Run service IAM could not be observed"

  canonical_url="$(canonical_service_url)"
  [[ -n "$canonical_url" ]] || die "Cloud Run service has no canonical status.url/status.uri"
  [[ "${canonical_url%/}" == "${origin%/}" ]] \
    || die "Cloud Run canonical service URL does not match the target origin"
  if [[ "$require_traffic" == "true" ]]; then
    verify_traffic_revision
    serving_revision_json="$(read_ready_serving_revision)" || exit 1
  else
    serving_revision_json="$service_json"
  fi
  if [[ "$role" == "paid" && "$require_traffic" == "true" ]]; then
    # The service template can hold a newer revision that never served.
    verify_result_image_environment "$serving_revision_json" "$allow_existing_service_predeploy_source_roll_forward" \
      || die "Cloud Run serving revision result image contract drifted"
  else
    verify_result_image_environment "$service_json" \
      || die "Cloud Run observed result image contract drifted"
  fi
  verify_gemini_provider_environment "$serving_revision_json" \
    || die "Cloud Run serving revision Gemini provider contract drifted"
  [[ "$(env_value "$project_var")" == "$project" ]] || die "Cloud Run observed project drifted"
  [[ "$(env_value "${prefix}_LOCATION")" == "$location" ]] || die "Cloud Run observed location drifted"
  [[ "$(env_value "$queue_var")" == "$queue" ]] || die "Cloud Run observed queue drifted"
  [[ "$(env_value "$target_var")" == "$target" ]] || die "Cloud Run observed target URL drifted"
  [[ "$(env_value "$audience_var")" == "$audience" ]] || die "Cloud Run observed OIDC audience drifted"
  observed_task_identity="$(env_value "$task_sa_var")"
  if [[ "$observed_task_identity" != "$task_sa" ]]; then
    [[ "$allow_existing_service_predeploy_initial_identity_roll_forward" == "true" \
       && "$observed_task_identity" == "$old_task_sa" ]] \
      || die "Cloud Run observed task identity drifted"
    log "predeploy: allowing exact initial task caller identity roll-forward"
  fi
  [[ "$(env_value "$maintenance_var")" == "$maintenance" ]] \
    || die "Cloud Run observed maintenance identity drifted"
  [[ "$(env_value "$maintenance_audience_var")" == "$maintenance_audience" ]] \
    || die "Cloud Run observed maintenance audience drifted"
  [[ "$(env_value "$recovery_gate_var")" == "$contract_recovery_enabled" ]] \
    || die "Cloud Run observed recovery gate drifted"
  [[ "$(env_value ANALYSIS_WORKLOAD_ROLE)" == "$role" ]] || die "Cloud Run observed workload role drifted"
  [[ "$(env_value ANALYSIS_CAPACITY_STAGE)" == "$contract_stage" ]] || die "Cloud Run observed capacity stage drifted"
  [[ "$(env_value ANALYSIS_CAPACITY_EXPANSION_CANARY)" == "$contract_expansion_canary" ]] \
    || die "Cloud Run observed expansion canary drifted"
  if [[ "$contract_stage" == "bootstrap" ]]; then
    [[ "$(env_value ANALYSIS_PROVIDER_ADMISSION_ENABLED)" == "false" ]] \
      || die "Cloud Run observed bootstrap admission gate must be false"
    for gate in "${required_gates[@]}"; do
      [[ "$(env_value "$gate")" == "false" ]] || die "Cloud Run observed bootstrap role gate must be false"
    done
  else
    [[ "$(env_value ANALYSIS_PROVIDER_ADMISSION_ENABLED)" == "true" ]] \
      || die "Cloud Run observed admission gate is not true"
    for gate in "${required_gates[@]}"; do
      [[ "$(env_value "$gate")" == "true" ]] || die "Cloud Run observed role enable gate is not true"
    done
  fi
  observed_runtime_identity="$(jq -r '.spec.template.spec.serviceAccountName // empty' <<<"$service_json")"
  if [[ "$observed_runtime_identity" != "$runtime" ]]; then
    [[ "$allow_existing_service_predeploy_initial_identity_roll_forward" == "true" \
       && "$observed_runtime_identity" == "$old_runtime" ]] \
      || die "Cloud Run runtime service account drifted"
    log "predeploy: allowing exact initial runtime identity roll-forward"
  fi
  [[ "$(jq -r '.spec.template.spec.containerConcurrency // empty' <<<"$service_json")" == "1" ]] \
    || die "Cloud Run containerConcurrency must be 1"
  [[ "$(number_annotation autoscaling.knative.dev/maxScale)" == "$contract_max_instances" ]] \
    || die "Cloud Run maxScale drifted"
  jq -e '
    (.spec.template.metadata.annotations // {}) as $annotations
    | if ($annotations | has("autoscaling.knative.dev/minScale"))
      then $annotations["autoscaling.knative.dev/minScale"] == 0
        or $annotations["autoscaling.knative.dev/minScale"] == "0"
      else true
      end
  ' <<<"$service_json" >/dev/null \
    || die "Cloud Run minScale must be 0"
  jq -e '.spec.template.spec.timeout == "600s"
      or .spec.template.spec.timeoutSeconds == 600
      or .spec.template.spec.timeoutSeconds == "600"' <<<"$service_json" >/dev/null \
    || die "Cloud Run timeout must be 600s/600 seconds"
  [[ "$(jq -r '.metadata.labels["analysis-workload-role"] // empty' <<<"$service_json")" == "$role" ]] \
    || die "Cloud Run workload-role label drifted"
  [[ "$(jq -r '.metadata.labels["analysis-capacity-stage"] // empty' <<<"$service_json")" == "$contract_stage" ]] \
    || die "Cloud Run capacity-stage label drifted"
  observed_source_sha="$(jq -r --arg key "$PROVENANCE_LABEL_KEY" '.metadata.labels[$key] // empty' <<<"$service_json")"
  if [[ "$observed_source_sha" != "$source_sha" ]]; then
    if [[ "$allow_existing_service_predeploy_initial_identity_roll_forward" == "true" ]]; then
      # Under the identity allowance only the externally asserted prior SHA is
      # acceptable, never an arbitrary syntactically valid older SHA.
      [[ "$observed_source_sha" == "$old_source_sha_assertion" ]] \
        || die "Cloud Run source provenance label drifted"
      log "predeploy: allowing the exact asserted prior Cloud Run source provenance label"
      source_roll_forward_observed="true"
    elif [[ "$allow_existing_service_predeploy_source_roll_forward" == "true" \
       && "$observed_source_sha" =~ ^[0-9a-f]{40}$ ]]; then
      log "predeploy: allowing an older valid Cloud Run source provenance label"
      source_roll_forward_observed="true"
    elif [[ "$allow_stale_bootstrap_provenance" == "true" \
       && "$stage" == "bootstrap" \
       && "$contract_stage" == "bootstrap" \
       && "$observed_source_sha" =~ ^[0-9a-f]{40}$ ]]; then
      log "bootstrap: reconciling an older valid Cloud Run source provenance label"
    else
      die "Cloud Run source provenance label drifted"
    fi
  fi
  jq -e '.spec.template.spec.containers[0].image // "" | test("@sha256:[0-9a-f]{64}$")' \
    <<<"$service_json" >/dev/null \
    || die "Cloud Run service image must be an immutable sha256 digest"
  [[ "$(jq -r '.spec.template.spec.containers[0].resources.limits.cpu // empty' <<<"$service_json")" == "$worker_cpu" ]] \
    || die "Cloud Run CPU contract drifted"
  [[ "$(jq -r '.spec.template.spec.containers[0].resources.limits.memory // empty' <<<"$service_json")" == "$worker_memory" ]] \
    || die "Cloud Run memory contract drifted"
  while IFS= read -r manifest_key; do
    if is_result_image_key "$manifest_key" || [[ "$manifest_key" == "ANALYSIS_GEMINI_PROVIDER" ]]; then continue; fi
    manifest_expected="$(manifest_value "$env_file" "$manifest_key")"
    observed_value="$(observed_manifest_value "$manifest_key")"
    if [[ "$observed_value" == "$manifest_expected" ]]; then
      continue
    fi
    if [[ "$manifest_key" == "PREFLIGHT_APIFY_API_TOKEN_SLOTS" \
       && "$allow_existing_service_predeploy_preflight_slot_roll_forward" == "true" \
       && "$source_roll_forward_observed" == "true" \
       && "$observed_value" == "primary,quinary,senary" \
       && "$manifest_expected" == "$PREFLIGHT_APIFY_API_TOKEN_SLOTS_VALUE" ]]; then
      log "predeploy: allowing exact preflight Apify slot-pool roll-forward"
      continue
    fi
    if [[ "$allow_existing_service_predeploy_initial_identity_roll_forward" == "true" ]] \
       && initial_identity_roll_forward_value_is_allowed \
         "$manifest_key" "$observed_value" "$manifest_expected"; then
      log "predeploy: allowing exact initial identity roll-forward for $manifest_key"
      continue
    fi
    if [[ "$allow_bootstrap_initial_transition_for_contract" == "true" ]] \
       && bootstrap_initial_transition_value_is_allowed \
         "$manifest_key" "$observed_value" "$manifest_expected"; then
      log "bootstrap: allowing exact activation transition for $manifest_key"
      continue
    fi
    case "$manifest_key" in
      ANALYSIS_V2_WORKER_ENABLED|ANALYSIS_V2_RECOVERY_ENABLED)
        if [[ "$allow_bootstrap_cross_role_gate_transition" == "true" \
           && "$observed_value" == "true" \
           && "$manifest_expected" == "false" ]]; then
          log "bootstrap: tolerating stale preflight cross-role $manifest_key=true before apply"
          continue
        fi
        ;;
    esac
    die "Cloud Run observed environment drifted for $manifest_key"
  done < <(jq -r 'keys[]' "$env_file")
  if [[ "$allow_existing_service_predeploy_preflight_secret_ref_roll_forward" == "true" \
     && "$source_roll_forward_observed" == "true" ]] \
    && preflight_secret_ref_roll_forward_is_exact; then
    preflight_secret_ref_roll_forward_observed="true"
    log "predeploy: allowing exact additive preflight Apify Secret Manager refs"
  fi
  if [[ "$allow_existing_service_predeploy_paid_secret_ref_roll_forward" == "true" \
     && "$source_roll_forward_observed" == "true" \
     && "$observed_source_sha" == "$PAID_INITIAL_PREDEPLOY_OLD_SOURCE_SHA" ]]; then
    paid_secret_ref_roll_forward_is_exact \
      || die "paid Secret Manager ref roll-forward requires the exact reviewed eight-ref starting set"
    paid_secret_ref_roll_forward_observed="true"
    log "predeploy: allowing exact additive paid Apify Secret Manager refs"
  fi
  for entry in "${secret_ref_entries[@]}"; do
    secret_env="${entry%%|*}"
    if is_result_image_key "$secret_env" || [[ "$secret_env" == "ANALYSIS_MONOGPT_OPENROUTER_KEY" ]]; then continue; fi
    remainder="${entry#*|}"
    secret_id="${remainder%%|*}"
    secret_version="${remainder#*|}"
    if verify_secret_ref "$secret_env" "$secret_id" "$secret_version"; then
      continue
    fi
    case "$secret_env" in
      APIFY_TERTIARY_API_TOKEN|APIFY_QUATERNARY_API_TOKEN|\
      APIFY_SEPTENARY_API_TOKEN|APIFY_OCTONARY_API_TOKEN|\
      APIFY_NONARY_API_TOKEN|APIFY_TENTH_API_TOKEN)
        [[ "$preflight_secret_ref_roll_forward_observed" == "true" \
           || "$paid_secret_ref_roll_forward_observed" == "true" ]] \
          || die "Cloud Run required Secret Manager ref drifted for $secret_env"
        ;;
      *)
        die "Cloud Run required Secret Manager ref drifted for $secret_env"
        ;;
    esac
  done
  if [[ "$allow_existing_service_predeploy_initial_identity_roll_forward" == "true" ]]; then
    # Never take generic verify_service_iam success or the generic reconcile on
    # the exceptional path; the dedicated barrier is the only route to the write.
    initial_identity_roll_forward_final_mutation_barrier
  elif verify_service_iam; then
    :
  elif [[ "$mode" == "apply" && "$reconcile_iam" == "true" ]]; then
    iam_policy_file="$(mktemp "${TMPDIR:-/tmp}/analysis-capacity-run-iam.XXXXXX")"
    write_exact_service_iam_policy "$iam_policy_file"
    gcloud run services set-iam-policy "$service" "$iam_policy_file" \
      "--project=$project" "--region=$region" --quiet
    service_iam_json="$(gcloud run services get-iam-policy "$service" \
      "--project=$project" "--region=$region" '--format=json')"
    verify_service_iam \
      || die "exact private Cloud Run invoker IAM was not observable after reconcile"
    rm -f -- "$iam_policy_file"
    iam_policy_file=""
  else
    die "Cloud Run invoker IAM is not private or the role's reviewed identities are missing"
  fi
  printf 'verified: %s worker canonical URL/serving revision, env gates, scaling, labels, runtime, pinned secrets, and private IAM\n' "$role"
}

verify_preflight_maintenance() {
  [[ "$role" == "preflight" ]] || return 0
  local maintenance_script="$(dirname "$0")/configure-analysis-preflight-maintenance.sh"
  local maintenance_args=()
  [[ "$mode" == "dry-run" ]] && maintenance_args+=(--dry-run)
  [[ "$mode" == "check" ]] && maintenance_args+=(--check)
  [[ "$mode" == "apply" ]] && maintenance_args+=(--apply)
  [[ "$reconcile_iam" == "true" ]] && maintenance_args+=(--reconcile-iam)
  [[ "$reconcile_jobs" == "true" ]] && maintenance_args+=(--reconcile-jobs)
  # The process environment has already been checked against the external
  # runtime manifest above.  Pass only role-scoped, non-secret scheduler inputs.
  PREFLIGHT_TASKS_RECOVERY_SCHEDULER_JOB="${PREFLIGHT_TASKS_RECOVERY_SCHEDULER_JOB:-analysis-preflight-recovery}" \
  PREFLIGHT_TASKS_RECOVERY_ENABLED="$recovery_enabled" \
  bash "$maintenance_script" "${maintenance_args[@]}"
}

observed_capacity_stage() {
  local observed
  observed="$(jq -r '.metadata.labels["analysis-capacity-stage"] // empty' <<<"$service_json")"
  if [[ -z "$observed" ]]; then
    observed="$(jq -r '[.spec.template.spec.containers[]?.env[]? | select(.name == "ANALYSIS_CAPACITY_STAGE") | .value][0] // empty' <<<"$service_json")"
  fi
  printf '%s\n' "$observed"
}

verify_stage_transition() {
  local observed_stage="$1"
  [[ -n "$observed_stage" ]] || die "Cloud Run observed capacity stage is missing"
  case "$stage:$observed_stage" in
    bootstrap:bootstrap|initial:bootstrap|initial:initial|expanded:initial|expanded:expanded)
      ;;
    *)
      die "unsafe capacity stage transition: observed=$observed_stage target=$stage; bootstrap must precede initial and initial must precede expanded"
      ;;
  esac
}

if [[ "$mode" == "check" ]]; then
  service_exists || die "Cloud Run service does not exist"
  verify_service_contract
  verify_legacy_quiescence
  verify_vercel_public_deployment
  verify_active_queue_oidc_contract
  verify_capacity_activation_readiness
  verify_preflight_maintenance
  exit 0
fi

if [[ "$mode" == "apply" ]]; then
  capacity_exclusion_start role-deployer "$role" "${original_args[@]}"
  if [[ -z "${ANALYSIS_CAPACITY_EXCLUSION_CONTROL_WRITE_FD:-}" ]]; then
    acquire_deploy_lock
  fi
fi

# Existing services are checked against their observed stage before any
# revision is deployed.  Only a missing bootstrap service is allowed to be
# created; an active stage can never bootstrap a missing service or bypass the
# pre-promotion barrier.
if service_exists; then
  service_json="$(gcloud run services describe "$service" \
    "--project=$project" "--region=$region" '--format=json')" \
    || die "Cloud Run service could not be observed for stage transition"
  previous_traffic_projection="$(traffic_projection "$service_json")"
  previous_traffic_spec="$(traffic_revision_spec "$service_json")"
  [[ -n "$previous_traffic_spec" ]] \
    || die "existing Cloud Run service must expose a non-empty exact traffic allocation"
  previous_ready_revision="$(jq -r '.status.latestReadyRevisionName // empty' <<<"$service_json")"
  observed_stage="$(observed_capacity_stage)"
  verify_stage_transition "$observed_stage"
  if [[ "$allow_bootstrap_initial_transition" == "true" ]]; then
    [[ "$observed_stage" == "bootstrap" ]] \
      || die "--allow-bootstrap-initial-transition requires an observed bootstrap service"
    [[ -n "$previous_traffic_spec" ]] \
      || die "bootstrap initial transition requires an existing serving service"
  fi
  allow_stale_bootstrap_provenance="false"
  allow_bootstrap_cross_role_gate_transition="false"
  allow_existing_service_predeploy_preflight_slot_roll_forward="false"
  allow_existing_service_predeploy_preflight_secret_ref_roll_forward="false"
  allow_existing_service_predeploy_paid_secret_ref_roll_forward="false"
  if [[ "$stage" == "bootstrap" && "$observed_stage" == "bootstrap" ]]; then
    allow_stale_bootstrap_provenance="true"
    [[ "$role" == "preflight" ]] && allow_bootstrap_cross_role_gate_transition="true"
  fi
  if [[ "$role" == "preflight" && "$stage" == "initial" && "$observed_stage" == "initial" ]]; then
    allow_existing_service_predeploy_preflight_slot_roll_forward="true"
    allow_existing_service_predeploy_preflight_secret_ref_roll_forward="true"
  fi
  if [[ "$role" == "paid" && "$stage" == "initial" && "$observed_stage" == "initial" ]]; then
    allow_existing_service_predeploy_paid_secret_ref_roll_forward="true"
  fi
  allow_existing_service_predeploy_initial_identity_roll_forward="false"
  if [[ "$allow_initial_identity_roll_forward" == "true" ]]; then
    [[ "$observed_stage" == "initial" ]] \
      || die "--allow-initial-identity-roll-forward requires an observed initial service"
    verify_initial_identity_roll_forward_preconditions
    allow_existing_service_predeploy_initial_identity_roll_forward="true"
  fi
  # Ordinary active apply for either role must prove the complete public
  # producer evidence chain and queue contract before verify_service_contract
  # can reconcile IAM.  The exceptional preflight identity path has its own
  # dedicated barrier below and is intentionally not enabled for paid.
  if [[ "$allow_initial_identity_roll_forward" != "true" ]]; then
    verify_vercel_public_deployment
    verify_active_queue_oidc_contract
  fi
  verify_service_contract "$observed_stage" true "$allow_stale_bootstrap_provenance" \
    "$allow_bootstrap_cross_role_gate_transition" \
    "$allow_bootstrap_initial_transition" \
    "true" \
    "$allow_existing_service_predeploy_preflight_slot_roll_forward" \
    "$allow_existing_service_predeploy_preflight_secret_ref_roll_forward" \
    "$allow_existing_service_predeploy_paid_secret_ref_roll_forward" \
    "$allow_existing_service_predeploy_initial_identity_roll_forward"
  verify_legacy_quiescence
  verify_vercel_public_deployment
  verify_active_queue_oidc_contract
  verify_capacity_activation_readiness
else
  [[ "$stage" == "bootstrap" ]] \
    || die "active capacity stages require an existing, verified bootstrap service"
  if [[ "$role" == "paid" ]]; then verify_paid_bootstrap_service_absent; fi
  previous_traffic_projection='[]'
  previous_traffic_spec=''
  previous_ready_revision=''
  log "bootstrap: Cloud Run service is absent; deploy will create the gates-off service before full verification"
fi

gcloud "${deploy_args[@]}"
if [[ "$stage" == "bootstrap" ]]; then
  verify_service_contract
else
  # The revision is intentionally not serving yet.  Re-read the complete
  # target contract, then perform the authoritative database barrier before
  # atomically promoting exactly the revision just verified.  --to-latest is
  # deliberately forbidden here: a concurrent deploy must not be able to move
  # unverified code into serving traffic.
  verify_service_contract "$stage" false
  staged_revision="$(jq -r '.status.latestCreatedRevisionName // empty' <<<"$service_json")"
  [[ -n "$staged_revision" && "$staged_revision" != "$previous_ready_revision" ]] \
    || die "Cloud Run did not expose a new exact staged ready revision"
  [[ "$(traffic_projection "$service_json")" == "$previous_traffic_projection" ]] \
    || die "Cloud Run traffic changed while the staged revision was being verified"
  verify_staged_revision "$staged_revision"
  verify_legacy_quiescence
  verify_vercel_public_deployment
  verify_active_queue_oidc_contract
  verify_capacity_activation_readiness
  rollback_armed="true"
  gcloud run services update-traffic "$service" \
    "--project=$project" "--region=$region" "--to-revisions=${staged_revision}=100" --quiet \
    || die "Cloud Run staged revision could not be promoted"
  verify_service_contract "$stage" true
  verify_legacy_quiescence
  verify_vercel_public_deployment
  verify_active_queue_oidc_contract
  verify_capacity_activation_readiness
fi
if [[ "$allow_initial_identity_roll_forward" == "true" ]]; then
  # The exceptional run must never resume the recovery scheduler: the paid role
  # and the final cross-role checks are still pending, and a resumed scheduler
  # would enqueue against a half-rotated system.  Re-prove it is still paused
  # and hand the sole resume to the external final rollout.
  verify_preflight_recovery_scheduler_quiescent
  log "resume deferred: the preflight recovery scheduler remains PAUSED; the external final rollout owns the sole resume of both recovery schedulers and both queues"
else
  verify_preflight_maintenance
fi
rollback_armed="false"
