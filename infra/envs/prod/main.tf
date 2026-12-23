# The prod project does not exist yet. Phase 7 creates it and gives the three variables in prod.tfvars.
terraform {
  required_version = ">= 1.14.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }

  # The bucket name follows the project ID, so Phase 7 passes it with -backend-config="bucket=...".
  backend "gcs" {
    prefix = "app"
  }
}

locals {
  environment = "prod"
}

provider "google" {
  project = var.project_id
  region  = "asia-northeast1"

  default_labels = {
    owner       = "vivastack"
    project     = "vivastack-invoice"
    environment = local.environment
  }
}

variable "project_id" {
  description = "GCP project ID of prod."
  type        = string
}

variable "approver_user_ids" {
  description = "Slack user IDs allowed to approve in prod."
  type        = list(string)
}

variable "allowed_recipients_version" {
  description = "Version number of the allowed-recipient-emails secret, or null. null means no restriction (mail can go to anyone); a version number makes the allow list apply. Write one of the two in prod.tfvars; there is no default."
  type        = string
  nullable    = true
}

module "app" {
  source = "../../modules/gcp-app"

  project_id                 = var.project_id
  environment                = local.environment
  approver_user_ids          = var.approver_user_ids
  allowed_recipients_version = var.allowed_recipients_version
}

output "app_service_account_email" {
  description = "Runtime service account."
  value       = module.app.app_service_account_email
}
