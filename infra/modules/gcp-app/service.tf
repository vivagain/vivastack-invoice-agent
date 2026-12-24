data "google_project" "current" {
  project_id = var.project_id
}

locals {
  service_url = "https://${local.name_prefix}-app-${var.project_number}.${var.region}.run.app"

  secret_envs = {
    DRIVE_INVOICE_FOLDER_ID = {
      secret  = "drive-invoice-folder-id"
      version = var.drive_invoice_folder_id_version
    }
    GEMINI_API_KEY = {
      secret  = "gemini-api-key"
      version = var.gemini_api_key_version
    }
    SLACK_BOT_TOKEN = {
      secret  = "slack-bot-token"
      version = var.slack_bot_token_version
    }
    SLACK_SIGNING_SECRET = {
      secret  = "slack-signing-secret"
      version = var.slack_signing_secret_version
    }
    SPREADSHEET_ID = {
      secret  = "spreadsheet-id"
      version = var.spreadsheet_id_version
    }
  }
}

resource "google_cloud_run_v2_service" "app" {
  name     = "${local.name_prefix}-app"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  # Slack cannot send a Google token. The app verifies Slack signatures and OIDC tokens itself (NFR-01).
  invoker_iam_disabled = true

  # A failed creation leaves the service tainted. This stops the next apply from replacing it.
  deletion_protection = true

  template {
    service_account = google_service_account.app.email
    timeout         = "300s"

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    containers {
      # Placeholder for the first apply. deploy.yml replaces it, and ignore_changes keeps the result.
      image = "us-docker.pkg.dev/cloudrun/container/hello"

      resources {
        # CPU only during requests. Without this line, a `resources` block switches it off.
        cpu_idle = true

        # Extra CPU while the container starts. Slack buttons need a reply within 3 seconds, and
        # min_instance_count stays 0 because an idle instance costs money.
        startup_cpu_boost = true

        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      env {
        name  = "APP_ENV"
        value = var.environment
      }

      env {
        name  = "APPROVER_USER_IDS"
        value = join(",", var.approver_user_ids)
      }

      env {
        name  = "INVOICE_FILE_PREFIXES"
        value = join(",", var.invoice_file_prefixes)
      }

      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }

      env {
        name  = "GCP_REGION"
        value = var.region
      }

      env {
        name  = "FIRESTORE_DATABASE_ID"
        value = google_firestore_database.this.name
      }

      env {
        name  = "CLOUD_TASKS_QUEUE"
        value = google_cloud_tasks_queue.app.name
      }

      env {
        name  = "TASKS_INVOKER_SA_EMAIL"
        value = google_service_account.tasks.email
      }

      # The account of the receiver's calls. The app does not read this yet; it will accept it for
      # /internal/tasks/prepare only (slice 3 of Phase 8).
      env {
        name  = "TASKS_INTAKE_SA_EMAIL"
        value = google_service_account.intake.email
      }

      env {
        name  = "SERVICE_URL"
        value = local.service_url
      }

      env {
        name  = "ALLOWED_CHANNEL_ID"
        value = var.allowed_channel_id
      }

      env {
        name  = "GEMINI_MODEL"
        value = var.gemini_model
      }

      env {
        name  = "SHARE_TTL_DAYS"
        value = tostring(var.share_ttl_days)
      }

      dynamic "env" {
        for_each = var.allowed_recipients_version[*]

        content {
          name = "ALLOWED_RECIPIENT_EMAILS"

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this["allowed-recipient-emails"].secret_id
              version = env.value
            }
          }
        }
      }

      dynamic "env" {
        for_each = local.secret_envs

        content {
          name = env.key

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this[env.value.secret].secret_id
              version = env.value.version
            }
          }
        }
      }

      startup_probe {
        # Check every second, so a started container gets traffic without waiting. Gives up after 60 s.
        period_seconds    = 1
        timeout_seconds   = 1
        failure_threshold = 60

        http_get {
          path = "/health"
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = data.google_project.current.number == var.project_number
      error_message = "project_number must match the actual GCP project number for project_id."
    }

    ignore_changes = [
      client,
      client_version,
      template[0].containers[0].image,
      template[0].labels,
      template[0].annotations,
    ]
  }

  depends_on = [
    google_project_service.this,
    google_secret_manager_secret_iam_member.app,
  ]
}
