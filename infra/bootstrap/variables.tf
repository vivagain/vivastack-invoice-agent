variable "project_id" {
  description = "GCP project ID of the environment."
  type        = string
}

variable "environment" {
  description = "Environment name. Used for labels and resource names."
  type        = string

  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be \"dev\" or \"prod\"."
  }
}

variable "region" {
  description = "Region for the tfstate bucket."
  type        = string
  default     = "asia-northeast1"
}

variable "verifier_members" {
  description = "Members allowed to impersonate the verification service account (for example user:<email>). Email addresses are not committed; put them in local.auto.tfvars, which git ignores."
  type        = set(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.verifier_members : can(regex("^(user|group|serviceAccount):[^@\\s]+@[^@\\s]+$", m))])
    error_message = "Each member must be user:, group: or serviceAccount: followed by an email address."
  }
}
