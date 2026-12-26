terraform {
  required_version = ">= 1.14.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }

  backend "gcs" {
    bucket = "vivastack-invoice-dev-518512-tfstate"
    prefix = "app"
  }
}

locals {
  project_id  = "vivastack-invoice-dev-518512"
  environment = "dev"
}

provider "google" {
  project = local.project_id
  region  = "asia-northeast1"

  default_labels = {
    owner       = "vivastack"
    project     = "vivastack-invoice"
    environment = local.environment
  }
}

module "app" {
  source = "../../modules/gcp-app"

  project_id                      = local.project_id
  project_number                  = "1089256227774"
  environment                     = local.environment
  approver_user_ids               = ["U0ACZGLEVHB"]
  allowed_channel_id              = "C0CV1D0H1MY"
  allowed_recipients_version      = "1"
  gemini_api_key_version          = "1"
  slack_bot_token_version         = "1"
  slack_signing_secret_version    = "1"
  drive_invoice_folder_id_version = "1"
  spreadsheet_id_version          = "1"
  gmail_credentials_version       = "1"
  mail_signature_version          = "1"

  # Created by hand (infra/README.md 8-(f)), so that its email address stays out of the state.
  alert_notification_channel = "projects/vivastack-invoice-dev-518512/notificationChannels/1576278874186940641"
}

output "app_service_account_email" {
  description = "Runtime service account."
  value       = module.app.app_service_account_email
}
