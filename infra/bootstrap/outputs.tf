output "tfstate_bucket" {
  description = "Bucket that holds the Terraform state."
  value       = google_storage_bucket.tfstate.name
}

output "verify_service_account_email" {
  description = "Verification service account (null when verifier_members is empty)."
  value       = one(google_service_account.verify[*].email)
}
