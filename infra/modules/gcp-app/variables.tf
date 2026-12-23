variable "project_id" {
  description = "GCP project ID of the environment."
  type        = string
}

variable "environment" {
  description = "Environment name. Becomes APP_ENV and part of every resource name."
  type        = string

  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be \"dev\" or \"prod\"."
  }

  # APP_ENV decides whether the recipient guard is mandatory, so it must match the project (NFR-02).
  validation {
    condition     = startswith(var.project_id, "vivastack-invoice-${var.environment}-")
    error_message = "project_id must start with \"vivastack-invoice-<environment>-\"."
  }
}

variable "region" {
  description = "Region of the regional resources."
  type        = string
  default     = "asia-northeast1"
}

variable "approver_user_ids" {
  description = "Slack user IDs allowed to approve, or [\"*\"] for everyone."
  type        = list(string)

  validation {
    condition     = length(var.approver_user_ids) > 0
    error_message = "approver_user_ids must not be empty."
  }

  # The same rule as APPROVER_USER_IDS in app/src/config/env.ts, so that a mistake fails here, not at startup.
  validation {
    condition     = (length(var.approver_user_ids) == 1 && var.approver_user_ids[0] == "*") || alltrue([for id in var.approver_user_ids : can(regex("^[UW][A-Z0-9]+$", id))])
    error_message = "approver_user_ids must be [\"*\"] alone, or Slack user IDs such as \"U0123ABCD\"."
  }
}

variable "invoice_file_prefixes" {
  description = "Accepted prefixes of invoice file names."
  type        = list(string)
  default     = ["VS", "VG"]

  # The same rule as INVOICE_FILE_PREFIXES in app/src/config/env.ts.
  validation {
    condition     = length(var.invoice_file_prefixes) > 0 && alltrue([for prefix in var.invoice_file_prefixes : can(regex("^[A-Z]+$", prefix))])
    error_message = "invoice_file_prefixes must list one or more prefixes of uppercase letters."
  }
}

variable "allowed_recipients_version" {
  description = "Version of the allowed-recipient-emails secret to use. Null means no restriction, which only prod may choose."
  type        = string
  nullable    = true

  validation {
    condition     = var.environment == "prod" || var.allowed_recipients_version != null
    error_message = "allowed_recipients_version is required unless environment is \"prod\"."
  }

  validation {
    condition     = var.allowed_recipients_version == null || can(regex("^[1-9][0-9]*$", var.allowed_recipients_version))
    error_message = "allowed_recipients_version must be a version number (not \"latest\")."
  }
}
