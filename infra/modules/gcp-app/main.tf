locals {
  name_prefix = "vivastack-invoice-${var.environment}"

  # The five APIs that infra/bootstrap enables are not repeated here.
  services = toset([
    "artifactregistry.googleapis.com",
    "cloudscheduler.googleapis.com",
    "cloudtasks.googleapis.com",
    "firestore.googleapis.com",
    "generativelanguage.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "sheets.googleapis.com",
    "sts.googleapis.com",
  ])

  # Containers only. People add the values, so no secret reaches the state.
  secrets = toset([
    "allowed-recipient-emails",
    "drive-invoice-folder-id",
    "gemini-api-key",
    "gmail-oauth-client",
    # Unused and empty. The refresh token is in gmail-oauth-client, together with its client.
    "gmail-refresh-token",
    # The mail signature (name and phone number), so it is a secret and not a variable.
    "mail-signature",
    "slack-bot-token",
    "slack-signing-secret",
    "spreadsheet-id",
  ])
}

resource "google_project_service" "this" {
  for_each = local.services

  service            = each.value
  disable_on_destroy = false
}

resource "google_artifact_registry_repository" "app" {
  repository_id = "${local.name_prefix}-app"
  location      = var.region
  format        = "DOCKER"

  # Every deployment adds an image, and storage costs money above 0.5 GiB. Tagged images cannot be
  # deleted while tags are immutable, so tags can move. The service runs a digest, so a moved tag
  # does not change what is running. Only the deploy account can write here (github.tf).
  docker_config {
    immutable_tags = false
  }

  cleanup_policy_dry_run = false

  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"

    condition {
      tag_state  = "ANY"
      older_than = "1209600s" # 14 days
    }
  }

  # Wins over the rule above, so the newest images stay even when nothing is deployed for weeks.
  # One build pushes up to 3 versions (an index, the image and its attestation), so this is at least 5 builds.
  # Artifact Registry never deletes an image that a remaining index refers to.
  cleanup_policies {
    id     = "keep-newest"
    action = "KEEP"

    most_recent_versions {
      keep_count = 15
    }
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret" "this" {
  for_each = local.secrets

  secret_id = "${local.name_prefix}-${each.value}"

  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  depends_on = [google_project_service.this]
}

resource "google_firestore_database" "this" {
  name                    = "${local.name_prefix}-db"
  location_id             = var.region
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"

  depends_on = [google_project_service.this]
}

# A task stops only after both limits are reached, so one that fails at once is tried more than 5 times.
# With the 300 s request timeout of the service, the last attempt ends within about 30 minutes of the
# first one, under the 1 hour that the revoke batch relies on.
resource "google_cloud_tasks_queue" "app" {
  name     = "${local.name_prefix}-app"
  location = var.region

  retry_config {
    max_attempts       = 5
    max_retry_duration = "1200s"
    min_backoff        = "10s"
    max_backoff        = "300s"
    max_doublings      = 4
  }

  # Logs every attempt, so that the alert (alert.tf) sees a task that never reached the app. The documentation
  # does not say what the log holds, so check that no task body (the request text) is in it (NFR-06, infra/README.md 8-(f)).
  stackdriver_logging_config {
    sampling_ratio = 1.0
  }

  depends_on = [google_project_service.this]
}

# The queue of the send tasks, which the app adds to itself after an approval. Kept apart from the queue above: the
# receiver cannot add to it, so a stolen receiver cannot start a send.
#
# A task stops only after both limits are reached (Cloud Tasks: "Configure Cloud Tasks queues"). Attempts come
# 60, 120, 240, 300, 300... s apart, so a task that fails at once is tried 5 times or more (it goes on until
# max_attempts and max_retry_duration are both reached), and the last attempt ends within about 40 minutes of
# the first (1800 s + 300 s of backoff + 300 s of work). That is under the 45 minutes after which a request
# counts as stuck, and the 1 hour of the cleanup batch (Phase 6).
# A request that was left half way lets the next attempt take over after 330 s: the 4th run, which starts 420 s
# after the first one (the third retry).
# One task at a time, so that two sends never overlap.
#
# desired_state is RUNNING in normal operation. Write "PAUSED" only to stop sends in an emergency
# (infra/README.md 11), and write "RUNNING" to start them again. Do not only delete the line. The PR that writes
# "PAUSED" must also change the check of desired_state in tests/module.tftest.hcl (it fails on "PAUSED").
resource "google_cloud_tasks_queue" "send" {
  name          = "${local.name_prefix}-send"
  location      = var.region
  desired_state = "RUNNING"

  retry_config {
    max_attempts       = 5
    max_retry_duration = "1800s"
    min_backoff        = "60s"
    max_backoff        = "300s"
    max_doublings      = 4
  }

  rate_limits {
    max_concurrent_dispatches = 1
  }

  # Logs every attempt, so that the alert (alert.tf) sees a send task that never reached the app. Without it, nobody
  # would notice. Check that no task body is in the log (NFR-06, infra/README.md 8-(f)).
  stackdriver_logging_config {
    sampling_ratio = 1.0
  }

  depends_on = [google_project_service.this]
}

# Off by default. Calls /health so that the app does not stop during working hours, which makes a preview
# about 4 seconds faster. Slack does not need it: the receiver answers in time from a stopped state. An instance
# stops after about 15 minutes without requests. This costs less than min_instance_count = 1, because an
# instance above the minimum is not billed while it is idle.
resource "google_cloud_scheduler_job" "keep_warm" {
  count = var.keep_warm_schedule == null ? 0 : 1

  name             = "${local.name_prefix}-keep-warm"
  description      = "Keeps the app from stopping during working hours."
  region           = var.region
  schedule         = var.keep_warm_schedule
  time_zone        = "Asia/Tokyo"
  attempt_deadline = "30s"

  # No retry_config: the default is no retries, and the next call comes soon enough. The API does not
  # store retry_count = 0, so writing it here would show up as a change in every plan.

  # No token: /health is public and returns only the status and the version. If the service stops
  # accepting unauthenticated calls (invoker_iam_disabled), this needs an OIDC token.
  http_target {
    http_method = "GET"
    uri         = "${local.service_url}/health"
  }

  depends_on = [google_project_service.this]
}
