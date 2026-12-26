resource "google_service_account" "app" {
  account_id   = "${local.name_prefix}-app"
  display_name = "Cloud Run service"
}

# Cloud Tasks signs its requests as this account. The app checks it (NFR-01).
resource "google_service_account" "tasks" {
  account_id   = "${local.name_prefix}-tasks"
  display_name = "Cloud Tasks caller"
}

# The receiver of Slack requests (receiver.tf). It reaches the signing secret, the queue and the intake
# account, and nothing else: no Firestore, Drive, Gmail or customer data.
resource "google_service_account" "slack" {
  account_id   = "${local.name_prefix}-slack"
  display_name = "Slack receiver"
}

# Cloud Tasks signs its calls as this account when the receiver adds a task. The app lets it call
# /internal/tasks/prepare and /internal/tasks/decision only, so a stolen receiver cannot start a send or a
# revoke (slice 3 of Phase 8).
resource "google_service_account" "intake" {
  account_id   = "${local.name_prefix}-intake"
  display_name = "Cloud Tasks caller for the Slack receiver"
}

resource "google_project_iam_member" "app_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = google_service_account.app.member
}

# The app adds the send tasks itself (the send queue below), and Cloud Tasks signs them as the tasks account,
# so the app must be allowed to act as it. The receiver cannot: it acts as the intake account only.
resource "google_service_account_iam_member" "app_acts_as_tasks" {
  service_account_id = google_service_account.tasks.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.app.member
}

# Only the secrets that the service reads today. Each phase adds the ones it connects. The signing secret is
# the receiver's: with it, a stolen app could send forged requests to the receiver.
resource "google_secret_manager_secret_iam_member" "app" {
  for_each = toset([
    "allowed-recipient-emails",
    "drive-invoice-folder-id",
    "gemini-api-key",
    "gmail-oauth-client",
    "mail-signature",
    "slack-bot-token",
    "spreadsheet-id",
  ])

  secret_id = google_secret_manager_secret.this[each.value].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.app.member
}

resource "google_cloud_tasks_queue_iam_member" "slack_enqueuer" {
  name     = google_cloud_tasks_queue.app.name
  location = google_cloud_tasks_queue.app.location
  role     = "roles/cloudtasks.enqueuer"
  member   = google_service_account.slack.member
}

# The app adds a task to the send queue only. The role is on that queue, not on the project: a project role would
# reach the queue of the receiver as well.
resource "google_cloud_tasks_queue_iam_member" "app_send_enqueuer" {
  name     = google_cloud_tasks_queue.send.name
  location = google_cloud_tasks_queue.send.location
  role     = "roles/cloudtasks.enqueuer"
  member   = google_service_account.app.member
}

# Adding a task that is signed as the intake account needs the right to act as it. The tasks account is
# not offered to the receiver.
resource "google_service_account_iam_member" "slack_acts_as_intake" {
  service_account_id = google_service_account.intake.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.slack.member
}

resource "google_secret_manager_secret_iam_member" "slack" {
  secret_id = google_secret_manager_secret.this["slack-signing-secret"].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.slack.member
}
