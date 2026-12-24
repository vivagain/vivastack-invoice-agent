# Read access for `terraform plan` in GitHub Actions. It covers the settings that Terraform refreshes,
# not Firestore documents, logs or secret values (roles/viewer would include the first two).
# projects.getIamPolicy is needed to refresh google_project_iam_member; it also shows who else has access.
resource "google_service_account" "plan" {
  count = local.plan_enabled ? 1 : 0

  account_id   = "${local.name_prefix}-plan"
  display_name = "GitHub Actions terraform plan"
}

resource "google_service_account_iam_member" "plan_federation" {
  count = local.plan_enabled ? 1 : 0

  service_account_id = google_service_account.plan[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.principal_prefix}/plan"
}

resource "google_project_iam_custom_role" "plan" {
  count = local.plan_enabled ? 1 : 0

  role_id     = "vivastackInvoice${title(var.environment)}Plan"
  title       = "${local.name_prefix}-plan"
  description = "Reads the settings that Terraform manages."
  permissions = [
    "artifactregistry.repositories.get",
    "artifactregistry.repositories.getIamPolicy",
    "cloudscheduler.jobs.get",
    "cloudtasks.queues.get",
    "cloudtasks.queues.getIamPolicy",
    "datastore.databases.get",
    "datastore.databases.getMetadata",
    "iam.googleapis.com/workloadIdentityPoolProviders.get",
    "iam.googleapis.com/workloadIdentityPools.get",
    # The provider also lists the attestation rules when it reads the pool
    "iam.googleapis.com/workloadIdentityPools.getAttestationRules",
    "iam.roles.get",
    "iam.serviceAccounts.get",
    "iam.serviceAccounts.getIamPolicy",
    # Reads the alert policy. The notification channel is created outside Terraform, so it needs no permission.
    "monitoring.alertPolicies.get",
    "resourcemanager.projects.get",
    "resourcemanager.projects.getIamPolicy",
    "run.services.get",
    "run.services.getIamPolicy",
    "secretmanager.secrets.get",
    "secretmanager.secrets.getIamPolicy",
    "serviceusage.services.get",
    "serviceusage.services.list",
    "storage.buckets.getIamPolicy",
  ]
}

resource "google_project_iam_member" "plan" {
  count = local.plan_enabled ? 1 : 0

  project = var.project_id
  role    = google_project_iam_custom_role.plan[0].id
  member  = google_service_account.plan[0].member
}

# Listing shows object names only. Reading is limited to the state of this configuration. What we write
# there (variables and resource values) must never be a secret value, an email address of a person or a
# name. Slack user IDs are fine. The one exception is what the provider records by itself: the Cloud Run
# `creator` and `last_modifier` hold the email address of whoever created or updated the service. Only
# people who can write to the repository can read them, and projects.getIamPolicy shows the same addresses.
resource "google_storage_bucket_iam_member" "plan_list" {
  count = local.plan_enabled ? 1 : 0

  bucket = "${var.project_id}-tfstate"
  role   = "roles/storage.legacyBucketReader"
  member = google_service_account.plan[0].member
}

resource "google_storage_bucket_iam_member" "plan_read" {
  count = local.plan_enabled ? 1 : 0

  bucket = "${var.project_id}-tfstate"
  role   = "roles/storage.objectViewer"
  member = google_service_account.plan[0].member

  condition {
    title      = "app-state-only"
    expression = "resource.name.startsWith(\"projects/_/buckets/${var.project_id}-tfstate/objects/app/\")"
  }
}
