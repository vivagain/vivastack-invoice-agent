# Runs offline. `apply` against the mock provider creates nothing.
mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      name   = "projects/p/serviceAccounts/mock@p.iam.gserviceaccount.com"
      email  = "mock@p.iam.gserviceaccount.com"
      member = "serviceAccount:mock@p.iam.gserviceaccount.com"
    }
  }

  mock_resource "google_iam_workload_identity_pool" {
    defaults = {
      name = "projects/1/locations/global/workloadIdentityPools/mock"
    }
  }
}

variables {
  project_id                 = "vivastack-invoice-dev-000000"
  environment                = "dev"
  approver_user_ids          = ["*"]
  allowed_recipients_version = "1"
}

run "dev_accepts_only_known_workflows" {
  assert {
    condition = google_iam_workload_identity_pool_provider.github.attribute_mapping["attribute.access"] == join("", [
      "((assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch')",
      " && assertion.workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/deploy-dev.yml@refs/heads/main'",
      " && assertion.job_workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/deploy.yml@refs/heads/main') ? 'deploy'",
      " : ((assertion.event_name == 'pull_request'",
      " && assertion.workflow_ref.startsWith('vivagain/vivastack-invoice-agent/.github/workflows/terraform-plan.yml@refs/pull/'))",
      " || ((assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch')",
      " && assertion.workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/terraform-plan.yml@refs/heads/main')) ? 'plan'",
      " : 'none'",
    ])
    error_message = "dev must accept only push and workflow_dispatch of deploy-dev.yml with deploy.yml of main, and terraform-plan.yml on pull requests and on main."
  }

  assert {
    condition     = google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository_id == '1506935399' && attribute.access != 'none'"
    error_message = "Tokens of other repositories and other workflows must be refused."
  }

  assert {
    condition     = endswith(google_service_account_iam_member.deploy_federation.member, "/attribute.access/deploy") && endswith(google_service_account_iam_member.plan_federation[0].member, "/attribute.access/plan")
    error_message = "Each service account must accept only its own kind of access."
  }
}

# TC-NFR-04-01 (the condition; the refusal itself is checked in prod in Phase 7)
run "prod_deploys_from_version_tags_only" {
  variables {
    project_id                 = "vivastack-invoice-prod-000000"
    environment                = "prod"
    approver_user_ids          = ["U0000001"]
    allowed_recipients_version = null
  }

  assert {
    condition = google_iam_workload_identity_pool_provider.github.attribute_mapping["attribute.access"] == join("", [
      "(assertion.workflow_ref.startsWith('vivagain/vivastack-invoice-agent/.github/workflows/deploy-prod.yml@refs/tags/v')",
      " && assertion.event_name == 'workflow_dispatch'",
      " && assertion.job_workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/deploy.yml@refs/heads/main') ? 'deploy'",
      " : (false) ? 'plan' : 'none'",
    ])
    error_message = "prod must accept only deploy-prod.yml, started by hand on a v* tag, with deploy.yml of main."
  }

  assert {
    condition     = length(google_service_account.plan) == 0 && length(google_project_iam_member.plan) == 0
    error_message = "Pull requests must have no access to prod."
  }

  assert {
    condition     = !contains(google_cloud_run_v2_service.app.template[0].containers[0].env[*].name, "ALLOWED_RECIPIENT_EMAILS")
    error_message = "prod runs without a recipient restriction when no version is given."
  }
}

run "dev_service_settings" {
  assert {
    condition = {
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.name => e.value if e.name != "ALLOWED_RECIPIENT_EMAILS"
      } == {
      APP_ENV               = "dev"
      APPROVER_USER_IDS     = "*"
      INVOICE_FILE_PREFIXES = "VS,VG"
    }
    error_message = "The service must receive the settings that the app requires at startup."
  }

  assert {
    condition = one([
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.value_source[0].secret_key_ref[0].version if e.name == "ALLOWED_RECIPIENT_EMAILS"
    ]) == "1"
    error_message = "The recipient addresses must come from a pinned secret version."
  }

  assert {
    condition     = google_cloud_run_v2_service.app.template[0].containers[0].resources[0].cpu_idle && google_cloud_run_v2_service.app.deletion_protection
    error_message = "CPU must be billed only during requests, and Terraform must not replace the service."
  }

  assert {
    condition     = keys(google_secret_manager_secret_iam_member.app) == ["allowed-recipient-emails"]
    error_message = "The app must read only the secrets that it uses."
  }

  assert {
    condition     = google_artifact_registry_repository.app.docker_config[0].immutable_tags
    error_message = "Image tags must be immutable, because deploy.yml reuses them."
  }

  # The secret that the app reads is the one for recipients, and nothing else.
  assert {
    condition = one([
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.value_source[0].secret_key_ref[0].secret if e.name == "ALLOWED_RECIPIENT_EMAILS"
    ]) == "vivastack-invoice-dev-allowed-recipient-emails"
    error_message = "ALLOWED_RECIPIENT_EMAILS must come from the allowed-recipient-emails secret."
  }

  assert {
    condition     = google_cloud_run_v2_service.app.invoker_iam_disabled
    error_message = "Slack cannot send a Google token, so the service must be open to calls (the app checks them)."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.app.template[0].containers[0].startup_probe[0].http_get[0].path == "/health"
      && google_cloud_run_v2_service.app.template[0].scaling[0].max_instance_count == 2
    )
    error_message = "The startup probe must call /health, and the service must stay within 2 instances."
  }

  assert {
    condition     = google_cloud_tasks_queue.app.retry_config[0].max_attempts == 5 && google_cloud_tasks_queue.app.retry_config[0].max_retry_duration == "1200s"
    error_message = "The queue must stop retrying within the time that the revoke batch relies on."
  }
}

# The roles that each account holds. A wider role would pass every other check.
run "dev_roles" {
  assert {
    condition     = google_project_iam_member.app_firestore.role == "roles/datastore.user"
    error_message = "The app must use Firestore as a user of the data only."
  }

  assert {
    condition     = google_cloud_run_v2_service_iam_member.deploy_developer.role == "roles/run.developer"
    error_message = "The deploy account must be a Cloud Run developer, not an admin."
  }

  assert {
    condition     = google_artifact_registry_repository_iam_member.deploy_writer.role == "roles/artifactregistry.writer"
    error_message = "The deploy account must only write images."
  }
}

# `terraform plan` reads state files. Anything it can read must never hold secrets or personal data.
run "dev_plan_access_is_narrow" {
  assert {
    condition = (
      google_storage_bucket_iam_member.plan_read[0].role == "roles/storage.objectViewer"
      && google_storage_bucket_iam_member.plan_read[0].bucket == "vivastack-invoice-dev-000000-tfstate"
      && google_storage_bucket_iam_member.plan_read[0].condition[0].expression == "resource.name.startsWith(\"projects/_/buckets/vivastack-invoice-dev-000000-tfstate/objects/app/\")"
    )
    error_message = "The plan account must read only the objects under app/ of the state bucket."
  }

  assert {
    condition = (
      google_storage_bucket_iam_member.plan_list[0].role == "roles/storage.legacyBucketReader"
      && google_storage_bucket_iam_member.plan_list[0].bucket == "vivastack-invoice-dev-000000-tfstate"
    )
    error_message = "The plan account must only list the state bucket."
  }

  assert {
    condition = length([
      for permission in google_project_iam_custom_role.plan[0].permissions : permission
      if anytrue([
        for prefix in [
          "secretmanager.versions.", "datastore.entities.", "logging.", "storage.objects.",
          "iam.serviceAccountKeys.", "iam.serviceAccounts.getAccessToken", "iam.serviceAccounts.actAs",
        ] : startswith(permission, prefix)
      ])
    ]) == 0
    error_message = "The plan role must not read secret values, Firestore documents, logs or objects, or act as an account."
  }

  # The whole list, so that adding any permission needs a change here too.
  assert {
    condition = google_project_iam_custom_role.plan[0].permissions == toset([
      "artifactregistry.repositories.get",
      "artifactregistry.repositories.getIamPolicy",
      "cloudtasks.queues.get",
      "cloudtasks.queues.getIamPolicy",
      "datastore.databases.get",
      "datastore.databases.getMetadata",
      "iam.googleapis.com/workloadIdentityPoolProviders.get",
      "iam.googleapis.com/workloadIdentityPools.get",
      "iam.googleapis.com/workloadIdentityPools.getAttestationRules",
      "iam.roles.get",
      "iam.serviceAccounts.get",
      "iam.serviceAccounts.getIamPolicy",
      "resourcemanager.projects.get",
      "resourcemanager.projects.getIamPolicy",
      "run.services.get",
      "run.services.getIamPolicy",
      "secretmanager.secrets.get",
      "secretmanager.secrets.getIamPolicy",
      "serviceusage.services.get",
      "serviceusage.services.list",
      "storage.buckets.getIamPolicy",
    ])
    error_message = "The plan role must hold exactly the listed read permissions."
  }
}

run "dev_requires_recipients" {
  command = plan

  variables {
    allowed_recipients_version = null
  }

  expect_failures = [var.allowed_recipients_version]
}

run "refuses_latest" {
  command = plan

  variables {
    allowed_recipients_version = "latest"
  }

  expect_failures = [var.allowed_recipients_version]
}

run "refuses_mismatched_project" {
  command = plan

  variables {
    environment = "prod"
  }

  expect_failures = [var.environment]
}

run "refuses_empty_approvers" {
  command = plan

  variables {
    approver_user_ids = []
  }

  expect_failures = [var.approver_user_ids]
}

run "refuses_malformed_approvers" {
  command = plan

  variables {
    approver_user_ids = ["U0000001", "not-an-id"]
  }

  expect_failures = [var.approver_user_ids]
}

run "refuses_wildcard_among_approvers" {
  command = plan

  variables {
    approver_user_ids = ["*", "U0000001"]
  }

  expect_failures = [var.approver_user_ids]
}

run "refuses_empty_file_prefixes" {
  command = plan

  variables {
    invoice_file_prefixes = []
  }

  expect_failures = [var.invoice_file_prefixes]
}

run "refuses_malformed_file_prefixes" {
  command = plan

  variables {
    invoice_file_prefixes = ["VS", "vg"]
  }

  expect_failures = [var.invoice_file_prefixes]
}
