locals {
  name_prefix = "vivastack-invoice-${var.environment}"

  services = toset([
    "cloudresourcemanager.googleapis.com",
    "drive.googleapis.com",
    "gmail.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
  ])
}

resource "google_project_service" "this" {
  for_each = local.services

  service            = each.value
  disable_on_destroy = false
}

resource "google_storage_bucket" "tfstate" {
  name                        = "${var.project_id}-tfstate"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  # Deletes noncurrent versions only, and always keeps the 20 most recent ones.
  lifecycle_rule {
    condition {
      num_newer_versions = 20
      with_state         = "ARCHIVED"
    }

    action {
      type = "Delete"
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Throwaway identity for the Drive check. No key is created; it is used through impersonation only.
resource "google_service_account" "verify" {
  count = length(var.verifier_members) > 0 ? 1 : 0

  account_id   = "${local.name_prefix}-verify"
  display_name = "Phase 1 Drive verification"

  depends_on = [google_project_service.this]
}

resource "google_service_account_iam_member" "verify_token_creator" {
  for_each = var.verifier_members

  service_account_id = google_service_account.verify[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = each.value
}
