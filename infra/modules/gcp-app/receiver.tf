# The Slack receiver: the same image as the app, started with src/receiver.ts. It checks the signature,
# the shape and the channel, adds a task to the queue and answers. It reads no Firestore, Drive or Gmail,
# and loads far fewer files than the app, so that a stopped instance answers Slack within 3 seconds.
# The settings follow service.tf (the app); the differences are noted below.
resource "google_cloud_run_v2_service" "receiver" {
  name     = "${local.name_prefix}-slack"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  # Slack cannot send a Google token. The receiver verifies the Slack signature itself (NFR-01).
  invoker_iam_disabled = true

  # A failed creation leaves the service tainted. This stops the next apply from replacing it.
  deletion_protection = true

  template {
    service_account = google_service_account.slack.email

    # The receiver gives up on a request after 10 s, so the 300 s of the app is not needed.
    timeout = "30s"

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    containers {
      # Placeholder for the first apply, as for the app. deploy.yml replaces it and sets the args
      # (node src/receiver.ts); ignore_changes keeps both. The sample image could not take the args.
      image = "us-docker.pkg.dev/cloudrun/container/hello"

      resources {
        # CPU only during requests. Without this line, a `resources` block switches it off.
        cpu_idle = true

        # Extra CPU while the container starts. min_instance_count stays 0 because an idle instance costs money.
        startup_cpu_boost = true

        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      # Exactly the settings of app/src/config/receiver-env.ts. SERVICE_URL is the app, not the receiver.
      env {
        name  = "APP_ENV"
        value = var.environment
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
        name  = "CLOUD_TASKS_QUEUE"
        value = google_cloud_tasks_queue.app.name
      }

      # The intake account, not the tasks account: the app lets it call /internal/tasks/prepare and /internal/tasks/decision only.
      env {
        name  = "TASKS_INVOKER_SA_EMAIL"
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
        name = "SLACK_SIGNING_SECRET"

        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.this["slack-signing-secret"].secret_id
            version = var.slack_signing_secret_version
          }
        }
      }

      startup_probe {
        # The TCP check of Cloud Run's default. The fastest HTTP check is once per second, and it added
        # 0.2 to 1.0 s after the receiver was ready (measured on dev), out of the 3 s that Slack waits.
        # /health is still checked after each deploy (deploy.yml).
        period_seconds    = 240
        timeout_seconds   = 240
        failure_threshold = 1

        tcp_socket {}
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
      template[0].containers[0].args,
      template[0].labels,
      template[0].annotations,
    ]
  }

  depends_on = [
    google_project_service.this,
    google_secret_manager_secret_iam_member.slack,
  ]
}
