resource "google_service_account" "app" {
  account_id   = "${local.name_prefix}-app"
  display_name = "Cloud Run service"
}

# Cloud Tasks signs its requests as this account. The app checks it (NFR-01).
resource "google_service_account" "tasks" {
  account_id   = "${local.name_prefix}-tasks"
  display_name = "Cloud Tasks caller"
}

resource "google_project_iam_member" "app_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = google_service_account.app.member
}

resource "google_cloud_tasks_queue_iam_member" "app_enqueuer" {
  name     = google_cloud_tasks_queue.app.name
  location = google_cloud_tasks_queue.app.location
  role     = "roles/cloudtasks.enqueuer"
  member   = google_service_account.app.member
}

resource "google_service_account_iam_member" "app_acts_as_tasks" {
  service_account_id = google_service_account.tasks.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.app.member
}

# Only the secrets that the service reads today. Each phase adds the ones it connects.
resource "google_secret_manager_secret_iam_member" "app" {
  for_each = toset([
    "allowed-recipient-emails",
    "drive-invoice-folder-id",
    "gemini-api-key",
    "slack-bot-token",
    "slack-signing-secret",
    "spreadsheet-id",
  ])

  secret_id = google_secret_manager_secret.this[each.value].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.app.member
}
