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

  project_id                 = local.project_id
  environment                = local.environment
  approver_user_ids          = ["*"]
  allowed_recipients_version = "1"
}

output "app_service_account_email" {
  description = "Runtime service account."
  value       = module.app.app_service_account_email
}
