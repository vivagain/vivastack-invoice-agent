locals {
  # Numeric IDs cannot be reused by someone else after a rename or a deletion.
  github_repository    = "vivagain/vivastack-invoice-agent"
  github_repository_id = "1506935399"

  workflows = "${local.github_repository}/.github/workflows"

  # The deploying job must run deploy.yml as it is on main. Editing the caller on a tag is not enough.
  runs_main_deploy = "assertion.job_workflow_ref == '${local.workflows}/deploy.yml@refs/heads/main'"

  # Only these events may deploy or plan from main. A trigger added later (pull_request_target, for one)
  # then gets no access until it is listed here.
  push_or_manual = "(assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch')"

  # Who may deploy: dev from main, prod from a v* tag started by hand (PRD change 11).
  deploy_conditions = {
    dev  = "${local.push_or_manual} && assertion.workflow_ref == '${local.workflows}/deploy-dev.yml@refs/heads/main' && ${local.runs_main_deploy}"
    prod = "assertion.workflow_ref.startsWith('${local.workflows}/deploy-prod.yml@refs/tags/v') && assertion.event_name == 'workflow_dispatch' && ${local.runs_main_deploy}"
  }
  # Who may read dev for `terraform plan`. A pull request can edit terraform-plan.yml itself, so this
  # does not hold back people who can push. What limits them is the role in plan-access.tf.
  plan_conditions = {
    dev = join(" || ", [
      "(assertion.event_name == 'pull_request' && assertion.workflow_ref.startsWith('${local.workflows}/terraform-plan.yml@refs/pull/'))",
      "(${local.push_or_manual} && assertion.workflow_ref == '${local.workflows}/terraform-plan.yml@refs/heads/main')",
    ])
    prod = "false"
  }

  deploy_condition = local.deploy_conditions[var.environment]
  plan_condition   = local.plan_conditions[var.environment]
  plan_enabled     = var.environment == "dev"

  principal_prefix = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.access"
}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "${local.name_prefix}-github"
  display_name              = "GitHub Actions"

  depends_on = [google_project_service.this]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-actions"
  display_name                       = "GitHub Actions"

  attribute_mapping = {
    "google.subject"   = "assertion.sub"
    "attribute.access" = "(${local.deploy_condition}) ? 'deploy' : (${local.plan_condition}) ? 'plan' : 'none'"
  }
  attribute_condition = "assertion.repository_id == '${local.github_repository_id}' && attribute.access != 'none'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "deploy" {
  account_id   = "${local.name_prefix}-deploy"
  display_name = "GitHub Actions deploy"
}

resource "google_service_account_iam_member" "deploy_federation" {
  service_account_id = google_service_account.deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.principal_prefix}/deploy"
}

resource "google_artifact_registry_repository_iam_member" "deploy_writer" {
  repository = google_artifact_registry_repository.app.name
  location   = google_artifact_registry_repository.app.location
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.deploy.member
}

resource "google_cloud_run_v2_service_iam_member" "deploy_developer" {
  name     = google_cloud_run_v2_service.app.name
  location = google_cloud_run_v2_service.app.location
  role     = "roles/run.developer"
  member   = google_service_account.deploy.member
}

resource "google_service_account_iam_member" "deploy_acts_as_app" {
  service_account_id = google_service_account.app.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.deploy.member
}

resource "google_cloud_run_v2_service_iam_member" "deploy_developer_receiver" {
  name     = google_cloud_run_v2_service.receiver.name
  location = google_cloud_run_v2_service.receiver.location
  role     = "roles/run.developer"
  member   = google_service_account.deploy.member
}

resource "google_service_account_iam_member" "deploy_acts_as_slack" {
  service_account_id = google_service_account.slack.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.deploy.member
}
