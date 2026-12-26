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

  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]+$", var.region))
    error_message = "region must be a valid GCP region such as \"asia-northeast1\"."
  }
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
  default     = ["VS"]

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

variable "project_number" {
  description = "GCP project number of the environment, used to build SERVICE_URL."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.project_number))
    error_message = "project_number must be a positive integer without leading zeros."
  }
}

variable "allowed_channel_id" {
  description = "Slack channel ID where mentions are accepted."
  type        = string

  validation {
    condition     = can(regex("^[CG][A-Z0-9]+$", var.allowed_channel_id))
    error_message = "allowed_channel_id must be a Slack channel ID starting with C or G."
  }
}

variable "gemini_model" {
  description = "Gemini model ID used for invoice request extraction."
  type        = string
  default     = "gemini-3.5-flash-lite"

  validation {
    condition     = can(regex("^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$", var.gemini_model))
    error_message = "gemini_model must be a valid model ID."
  }
}

variable "share_ttl_days" {
  description = "Number of days before Drive sharing links are revoked."
  type        = number
  default     = 30

  validation {
    condition     = var.share_ttl_days >= 1 && var.share_ttl_days <= 365 && floor(var.share_ttl_days) == var.share_ttl_days
    error_message = "share_ttl_days must be an integer between 1 and 365."
  }
}

variable "gemini_api_key_version" {
  description = "Version of the gemini-api-key secret."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.gemini_api_key_version))
    error_message = "gemini_api_key_version must be a version number (not \"latest\")."
  }
}

variable "slack_bot_token_version" {
  description = "Version of the slack-bot-token secret."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.slack_bot_token_version))
    error_message = "slack_bot_token_version must be a version number (not \"latest\")."
  }
}

variable "slack_signing_secret_version" {
  description = "Version of the slack-signing-secret secret."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.slack_signing_secret_version))
    error_message = "slack_signing_secret_version must be a version number (not \"latest\")."
  }
}

variable "drive_invoice_folder_id_version" {
  description = "Version of the drive-invoice-folder-id secret."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.drive_invoice_folder_id_version))
    error_message = "drive_invoice_folder_id_version must be a version number (not \"latest\")."
  }
}

variable "spreadsheet_id_version" {
  description = "Version of the spreadsheet-id secret."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.spreadsheet_id_version))
    error_message = "spreadsheet_id_version must be a version number (not \"latest\")."
  }
}

variable "gmail_credentials_version" {
  description = "Version of the gmail-oauth-client secret. Its value is one JSON object with the OAuth client and the refresh token, which are always replaced together."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.gmail_credentials_version))
    error_message = "gmail_credentials_version must be a version number (not \"latest\")."
  }
}

variable "mail_signature_version" {
  description = "Version of the mail-signature secret."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.mail_signature_version))
    error_message = "mail_signature_version must be a version number (not \"latest\")."
  }
}

variable "alert_notification_channel" {
  description = "ID of the notification channel for the failure alert, such as projects/<project_id>/notificationChannels/<number>. Create it outside Terraform: a channel resource would keep the email address in the state."
  type        = string

  # Only the ID is accepted, and only of this project. A wrong ID fails here, not after a change that silently notifies no one.
  validation {
    condition     = can(regex("^projects/${var.project_id}/notificationChannels/[0-9]+$", var.alert_notification_channel))
    error_message = "alert_notification_channel must be projects/<project_id>/notificationChannels/<number>, with the project_id of this environment."
  }
}

variable "keep_warm_schedule" {
  description = "Cron schedule (Asia/Tokyo) of the calls that keep the app from stopping, such as \"*/10 8-19 * * 1-5\". Null (the default) creates no job."
  type        = string
  nullable    = true
  default     = null

  validation {
    condition     = var.keep_warm_schedule == null || can(regex("^[0-9*/,-]+( [0-9*/,-]+){4}$", var.keep_warm_schedule))
    error_message = "keep_warm_schedule must have five cron fields, or be null."
  }
}
