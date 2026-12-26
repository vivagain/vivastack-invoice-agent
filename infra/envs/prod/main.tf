# The prod project does not exist yet. Phase 7 creates it and gives the thirteen variables in prod.tfvars.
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

variable "project_number" {
  description = "GCP project number of prod."
  type        = string
}

variable "approver_user_ids" {
  description = "Slack user IDs allowed to approve in prod."
  type        = list(string)
}

variable "allowed_channel_id" {
  description = "Slack channel ID where mentions are accepted in prod."
  type        = string
}

variable "allowed_recipients_version" {
  description = "Version number of the allowed-recipient-emails secret, or null. null means no restriction (mail can go to anyone); a version number makes the allow list apply. Write one of the two in prod.tfvars; there is no default."
  type        = string
  nullable    = true
}

variable "gemini_api_key_version" {
  description = "Version number of the gemini-api-key secret in prod."
  type        = string
}

variable "slack_bot_token_version" {
  description = "Version number of the slack-bot-token secret in prod."
  type        = string
}

variable "slack_signing_secret_version" {
  description = "Version number of the slack-signing-secret secret in prod."
  type        = string
}

variable "drive_invoice_folder_id_version" {
  description = "Version number of the drive-invoice-folder-id secret in prod."
  type        = string
}

variable "spreadsheet_id_version" {
  description = "Version number of the spreadsheet-id secret in prod."
  type        = string
}

variable "gmail_credentials_version" {
  description = "Version number of the gmail-oauth-client secret in prod."
  type        = string
}

variable "mail_signature_version" {
  description = "Version number of the mail-signature secret in prod."
  type        = string
}

variable "alert_notification_channel" {
  description = "ID of the notification channel for the failure alert in prod, such as projects/<project_id>/notificationChannels/<number>. Created outside Terraform (infra/README.md 8-(f))."
  type        = string
}

module "app" {
  source = "../../modules/gcp-app"

  project_id                      = var.project_id
  project_number                  = var.project_number
  environment                     = local.environment
  approver_user_ids               = var.approver_user_ids
  allowed_channel_id              = var.allowed_channel_id
  allowed_recipients_version      = var.allowed_recipients_version
  gemini_api_key_version          = var.gemini_api_key_version
  slack_bot_token_version         = var.slack_bot_token_version
  slack_signing_secret_version    = var.slack_signing_secret_version
  drive_invoice_folder_id_version = var.drive_invoice_folder_id_version
  spreadsheet_id_version          = var.spreadsheet_id_version
  gmail_credentials_version       = var.gmail_credentials_version
  mail_signature_version          = var.mail_signature_version
  alert_notification_channel      = var.alert_notification_channel
}

output "app_service_account_email" {
  description = "Runtime service account."
  value       = module.app.app_service_account_email
}
