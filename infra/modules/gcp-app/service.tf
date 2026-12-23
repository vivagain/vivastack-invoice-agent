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

      startup_probe {
        period_seconds    = 5
        timeout_seconds   = 3
        failure_threshold = 12

        http_get {
          path = "/health"
        }
      }
    }
  }

  lifecycle {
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
