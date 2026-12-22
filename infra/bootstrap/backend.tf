# The bucket name is passed to `terraform init` with -backend-config="bucket=...".
terraform {
  backend "gcs" {
    prefix = "bootstrap"
  }
}
