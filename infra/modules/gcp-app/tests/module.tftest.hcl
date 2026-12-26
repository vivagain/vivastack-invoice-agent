# Runs offline. `apply` against the mock provider creates nothing.
mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }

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

# The mock gives every service account the same name. Distinct values let an assertion tell the accounts
# apart, so that a role granted to the wrong account fails a test.
override_resource {
  target = google_service_account.app
  values = {
    name   = "projects/p/serviceAccounts/app@p.iam.gserviceaccount.com"
    email  = "app@p.iam.gserviceaccount.com"
    member = "serviceAccount:app@p.iam.gserviceaccount.com"
  }
}

override_resource {
  target = google_service_account.tasks
  values = {
    name   = "projects/p/serviceAccounts/tasks@p.iam.gserviceaccount.com"
    email  = "tasks@p.iam.gserviceaccount.com"
    member = "serviceAccount:tasks@p.iam.gserviceaccount.com"
  }
}

override_resource {
  target = google_service_account.slack
  values = {
    name   = "projects/p/serviceAccounts/slack@p.iam.gserviceaccount.com"
    email  = "slack@p.iam.gserviceaccount.com"
    member = "serviceAccount:slack@p.iam.gserviceaccount.com"
  }
}

override_resource {
  target = google_service_account.intake
  values = {
    name   = "projects/p/serviceAccounts/intake@p.iam.gserviceaccount.com"
    email  = "intake@p.iam.gserviceaccount.com"
    member = "serviceAccount:intake@p.iam.gserviceaccount.com"
  }
}

override_resource {
  target = google_service_account.deploy
  values = {
    name   = "projects/p/serviceAccounts/deploy@p.iam.gserviceaccount.com"
    email  = "deploy@p.iam.gserviceaccount.com"
    member = "serviceAccount:deploy@p.iam.gserviceaccount.com"
  }
}

variables {
  project_id                      = "vivastack-invoice-dev-000000"
  project_number                  = "123456789012"
  environment                     = "dev"
  approver_user_ids               = ["*"]
  allowed_channel_id              = "C0123456789"
  allowed_recipients_version      = "1"
  gemini_api_key_version          = "1"
  slack_bot_token_version         = "1"
  slack_signing_secret_version    = "1"
  drive_invoice_folder_id_version = "1"
  spreadsheet_id_version          = "1"
  gmail_credentials_version       = "7" # Not "1", so that a swapped version fails a test.
  mail_signature_version          = "8"
  alert_notification_channel      = "projects/vivastack-invoice-dev-000000/notificationChannels/1234567890123456789"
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
    alert_notification_channel = "projects/vivastack-invoice-prod-000000/notificationChannels/1234567890123456789"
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
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.name => e.value if length(e.value_source) == 0
      } == {
      ALLOWED_CHANNEL_ID     = "C0123456789"
      APP_ENV                = "dev"
      APPROVER_USER_IDS      = "*"
      CLOUD_TASKS_SEND_QUEUE = "vivastack-invoice-dev-send"
      FIRESTORE_DATABASE_ID  = "vivastack-invoice-dev-db"
      GCP_PROJECT_ID         = "vivastack-invoice-dev-000000"
      GCP_REGION             = "asia-northeast1"
      GEMINI_MODEL           = "gemini-3.5-flash-lite"
      INVOICE_FILE_PREFIXES  = "VS"
      SERVICE_URL            = "https://vivastack-invoice-dev-app-123456789012.asia-northeast1.run.app"
      SHARE_TTL_DAYS         = "30"
      TASKS_INTAKE_SA_EMAIL  = "intake@p.iam.gserviceaccount.com"
      TASKS_INVOKER_SA_EMAIL = "tasks@p.iam.gserviceaccount.com"
    }
    error_message = "The service must receive the settings that the app requires at startup, and the name of the send queue."
  }

  assert {
    condition = {
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.name => {
        secret  = e.value_source[0].secret_key_ref[0].secret
        version = e.value_source[0].secret_key_ref[0].version
      } if length(e.value_source) > 0
      } == {
      ALLOWED_RECIPIENT_EMAILS = {
        secret  = "vivastack-invoice-dev-allowed-recipient-emails"
        version = "1"
      }
      DRIVE_INVOICE_FOLDER_ID = {
        secret  = "vivastack-invoice-dev-drive-invoice-folder-id"
        version = "1"
      }
      GEMINI_API_KEY = {
        secret  = "vivastack-invoice-dev-gemini-api-key"
        version = "1"
      }
      GMAIL_CREDENTIALS = {
        secret  = "vivastack-invoice-dev-gmail-oauth-client"
        version = "7"
      }
      MAIL_SIGNATURE = {
        secret  = "vivastack-invoice-dev-mail-signature"
        version = "8"
      }
      SLACK_BOT_TOKEN = {
        secret  = "vivastack-invoice-dev-slack-bot-token"
        version = "1"
      }
      SPREADSHEET_ID = {
        secret  = "vivastack-invoice-dev-spreadsheet-id"
        version = "1"
      }
    }
    error_message = "All secrets must come from pinned secret versions."
  }

  assert {
    condition     = google_cloud_run_v2_service.app.template[0].containers[0].resources[0].cpu_idle && google_cloud_run_v2_service.app.deletion_protection
    error_message = "CPU must be billed only during requests, and Terraform must not replace the service."
  }

  assert {
    condition = keys(google_secret_manager_secret_iam_member.app) == [
      "allowed-recipient-emails",
      "drive-invoice-folder-id",
      "gemini-api-key",
      "gmail-oauth-client",
      "mail-signature",
      "slack-bot-token",
      "spreadsheet-id",
    ]
    error_message = "The app must read only the 7 secrets that it uses. The signing secret belongs to the receiver, and gmail-refresh-token stays empty: the token is in gmail-oauth-client."
  }

  assert {
    condition = alltrue([
      for name, access in google_secret_manager_secret_iam_member.app :
      access.role == "roles/secretmanager.secretAccessor"
      && access.member == "serviceAccount:app@p.iam.gserviceaccount.com"
      && access.secret_id == google_secret_manager_secret.this[name].id
    ])
    error_message = "Only the app account may read these secrets, with the read-only role."
  }

  assert {
    condition = keys(google_secret_manager_secret.this) == [
      "allowed-recipient-emails",
      "drive-invoice-folder-id",
      "gemini-api-key",
      "gmail-oauth-client",
      "gmail-refresh-token",
      "mail-signature",
      "slack-bot-token",
      "slack-signing-secret",
      "spreadsheet-id",
    ]
    error_message = "All 9 secret containers must exist. gmail-refresh-token has a container only: the app does not read it."
  }

  assert {
    condition     = !google_artifact_registry_repository.app.docker_config[0].immutable_tags
    error_message = "Tagged images cannot be deleted while tags are immutable, so old images would pile up."
  }

  # These check the settings only. That a keep rule wins over a delete rule is up to Artifact Registry.
  assert {
    condition = (
      length(google_artifact_registry_repository.app.cleanup_policies) == 2
      && !google_artifact_registry_repository.app.cleanup_policy_dry_run
    )
    error_message = "The cleanup must run for real, with one delete rule and one keep rule."
  }

  assert {
    condition = [
      for policy in google_artifact_registry_repository.app.cleanup_policies :
      [policy.action, policy.condition[0].tag_state, policy.condition[0].older_than]
      if policy.id == "delete-old"
    ] == [["DELETE", "ANY", "1209600s"]]
    error_message = "Images older than 14 days must be deleted, tagged or not."
  }

  assert {
    condition = [
      for policy in google_artifact_registry_repository.app.cleanup_policies :
      [policy.action, tostring(policy.most_recent_versions[0].keep_count)]
      if policy.id == "keep-newest"
    ] == [["KEEP", "15"]]
    error_message = "The newest 15 versions must stay, however old they are."
  }

  assert {
    condition     = google_cloud_run_v2_service.app.invoker_iam_disabled
    error_message = "The service stays open to calls until Phase 7 closes it. The app checks every call to /internal itself."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.app.template[0].containers[0].startup_probe[0].http_get[0].path == "/health"
      && google_cloud_run_v2_service.app.template[0].scaling[0].max_instance_count == 2
    )
    error_message = "The startup probe must call /health, and the service must stay within 2 instances."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.app.template[0].scaling[0].min_instance_count == 0
      && google_cloud_run_v2_service.app.template[0].containers[0].resources[0].startup_cpu_boost
      && google_cloud_run_v2_service.app.template[0].containers[0].startup_probe[0].period_seconds == 1
      && google_cloud_run_v2_service.app.template[0].containers[0].startup_probe[0].timeout_seconds == 1
      && google_cloud_run_v2_service.app.template[0].containers[0].startup_probe[0].failure_threshold == 60
    )
    error_message = "No idle instance may be billed, so a stopped service must start fast: CPU boost and a probe every second for up to 60 s."
  }

  assert {
    condition     = google_cloud_tasks_queue.app.retry_config[0].max_attempts == 5 && google_cloud_tasks_queue.app.retry_config[0].max_retry_duration == "1200s"
    error_message = "The queue must stop retrying within the time that the revoke batch relies on."
  }

  assert {
    condition     = google_cloud_tasks_queue.app.stackdriver_logging_config[0].sampling_ratio == 1
    error_message = "Every attempt must be logged. The alert finds the tasks that never reached the app in this log."
  }
}

# The send queue holds one task per approved request, one at a time. The numbers come from "排他と再試行の計算" of the
# plan of Phase 5: a task is tried until both limits are reached, and the last attempt ends within about 40 minutes.
run "dev_send_queue" {
  assert {
    condition     = google_cloud_tasks_queue.send.name == "vivastack-invoice-dev-send" && google_cloud_tasks_queue.send.location == "asia-northeast1"
    error_message = "The send queue must be named vivastack-invoice-<env>-send, in the region of the app."
  }

  assert {
    condition = (
      google_cloud_tasks_queue.send.retry_config[0].max_attempts == 5
      && google_cloud_tasks_queue.send.retry_config[0].max_retry_duration == "1800s"
      && google_cloud_tasks_queue.send.retry_config[0].min_backoff == "60s"
      && google_cloud_tasks_queue.send.retry_config[0].max_backoff == "300s"
      && google_cloud_tasks_queue.send.retry_config[0].max_doublings == 4
    )
    error_message = "The send queue must keep trying until 5 attempts and 30 minutes are both reached, 60 s to 300 s apart, so that the lock of a dead attempt (330 s) has expired by the 4th run (the third retry, 420 s after the first)."
  }

  assert {
    condition     = google_cloud_tasks_queue.send.rate_limits[0].max_concurrent_dispatches == 1
    error_message = "The send queue must run one task at a time."
  }

  assert {
    condition     = google_cloud_tasks_queue.send.stackdriver_logging_config[0].sampling_ratio == 1
    error_message = "Every attempt must be logged. The alert finds the tasks that never reached the app in this log."
  }

  assert {
    condition     = google_cloud_tasks_queue.send.desired_state != "PAUSED"
    error_message = "The send queue must not be PAUSED in the merged code. Null and RUNNING pass. The PR that pauses it in an emergency changes this check too (infra/README.md 11)."
  }

  # The app queue keeps its own limits: a revoke batch relies on its 20 minutes.
  assert {
    condition     = google_cloud_tasks_queue.app.retry_config[0].max_retry_duration == "1200s" && google_cloud_tasks_queue.send.name != google_cloud_tasks_queue.app.name
    error_message = "The send queue must be a separate queue from the one that the receiver adds tasks to."
  }
}

run "service_is_not_kept_warm_by_default" {
  assert {
    condition     = length(google_cloud_scheduler_job.keep_warm) == 0
    error_message = "The receiver answers Slack in time from a stopped state, so no job may call the app by default."
  }
}

run "keep_warm_can_be_turned_on" {
  variables {
    keep_warm_schedule = "*/10 8-19 * * 1-5"
  }

  assert {
    condition = (
      google_cloud_scheduler_job.keep_warm[0].schedule == "*/10 8-19 * * 1-5"
      && google_cloud_scheduler_job.keep_warm[0].time_zone == "Asia/Tokyo"
    )
    error_message = "The service must be called every 10 minutes on weekdays from 8:00 to 19:50 JST."
  }

  assert {
    condition = (
      google_cloud_scheduler_job.keep_warm[0].http_target[0].http_method == "GET"
      && google_cloud_scheduler_job.keep_warm[0].http_target[0].uri == "https://vivastack-invoice-dev-app-123456789012.asia-northeast1.run.app/health"
      && length(google_cloud_scheduler_job.keep_warm[0].http_target[0].oidc_token) == 0
      && length(google_cloud_scheduler_job.keep_warm[0].http_target[0].oauth_token) == 0
    )
    error_message = "The job must only read /health, without credentials."
  }
}

run "refuses_malformed_keep_warm_schedule" {
  command = plan

  variables {
    keep_warm_schedule = "every 10 minutes"
  }

  expect_failures = [var.keep_warm_schedule]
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
      "cloudscheduler.jobs.get",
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
      "monitoring.alertPolicies.get",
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

run "dev_enables_the_apis_that_it_uses" {
  assert {
    condition = alltrue([
      for api in ["monitoring.googleapis.com", "logging.googleapis.com", "run.googleapis.com", "cloudtasks.googleapis.com"] :
      contains(keys(google_project_service.this), api)
    ])
    error_message = "The alert policy needs the Monitoring API and the log filter needs the Logging API."
  }

  assert {
    condition     = length(google_project_service.this) == 11
    error_message = "The module enables 11 APIs; the 5 of infra/bootstrap are not repeated."
  }
}

# The receiver answers Slack, so it must be as light as the app and must hold less.
run "dev_receiver_service_settings" {
  assert {
    condition = (
      google_cloud_run_v2_service.receiver.name == "vivastack-invoice-dev-slack"
      && google_cloud_run_v2_service.receiver.location == "asia-northeast1"
      && google_cloud_run_v2_service.receiver.template[0].service_account == "slack@p.iam.gserviceaccount.com"
    )
    error_message = "The receiver must be named ...-slack and run as its own account."
  }

  assert {
    condition = {
      for e in google_cloud_run_v2_service.receiver.template[0].containers[0].env : e.name => e.value if length(e.value_source) == 0
      } == {
      ALLOWED_CHANNEL_ID     = "C0123456789"
      APP_ENV                = "dev"
      CLOUD_TASKS_QUEUE      = "vivastack-invoice-dev-app"
      GCP_PROJECT_ID         = "vivastack-invoice-dev-000000"
      GCP_REGION             = "asia-northeast1"
      SERVICE_URL            = "https://vivastack-invoice-dev-app-123456789012.asia-northeast1.run.app"
      TASKS_INVOKER_SA_EMAIL = "intake@p.iam.gserviceaccount.com"
    }
    error_message = "The receiver must receive the settings of app/src/config/receiver-env.ts: the URL of the app (not its own), and the intake account (not the tasks account)."
  }

  assert {
    condition = {
      for e in google_cloud_run_v2_service.receiver.template[0].containers[0].env : e.name => {
        secret  = e.value_source[0].secret_key_ref[0].secret
        version = e.value_source[0].secret_key_ref[0].version
      } if length(e.value_source) > 0
      } == {
      SLACK_SIGNING_SECRET = {
        secret  = "vivastack-invoice-dev-slack-signing-secret"
        version = "1"
      }
    }
    error_message = "The receiver must read only the signing secret, from the same pinned version as the app."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.receiver.invoker_iam_disabled
      && google_cloud_run_v2_service.receiver.ingress == "INGRESS_TRAFFIC_ALL"
      && google_cloud_run_v2_service.receiver.deletion_protection
    )
    error_message = "Slack cannot send a Google token, so the receiver must be open to calls (it verifies the signature), and Terraform must not replace it."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.receiver.template[0].scaling[0].min_instance_count == 0
      && google_cloud_run_v2_service.receiver.template[0].scaling[0].max_instance_count == 2
      && google_cloud_run_v2_service.receiver.template[0].containers[0].resources[0].cpu_idle
      && google_cloud_run_v2_service.receiver.template[0].containers[0].resources[0].startup_cpu_boost
    )
    error_message = "No idle instance may be billed (min 0, CPU only during requests), and a stopped receiver must start fast (CPU boost)."
  }

  assert {
    condition = (
      length(google_cloud_run_v2_service.receiver.template[0].containers[0].startup_probe[0].tcp_socket) == 1
      && length(google_cloud_run_v2_service.receiver.template[0].containers[0].startup_probe[0].http_get) == 0
      && google_cloud_run_v2_service.receiver.template[0].containers[0].startup_probe[0].period_seconds == 240
      && google_cloud_run_v2_service.receiver.template[0].containers[0].startup_probe[0].timeout_seconds == 240
      && google_cloud_run_v2_service.receiver.template[0].containers[0].startup_probe[0].failure_threshold == 1
    )
    error_message = "The receiver must use the TCP check of Cloud Run's default, because a check once per second can add up to 1 s to a cold start."
  }

  # The first apply runs a sample image, which cannot take the receiver's arguments. deploy.yml sets them.
  assert {
    condition     = length(coalesce(google_cloud_run_v2_service.receiver.template[0].containers[0].args, [])) == 0
    error_message = "The receiver must have no args in Terraform."
  }
}

# The receiver account holds three things only. The tasks account, which can call every /internal/* path of
# the app, is not among them.
run "dev_receiver_roles" {
  assert {
    condition = (
      google_secret_manager_secret_iam_member.slack.secret_id == google_secret_manager_secret.this["slack-signing-secret"].id
      && google_secret_manager_secret_iam_member.slack.role == "roles/secretmanager.secretAccessor"
      && google_secret_manager_secret_iam_member.slack.member == "serviceAccount:slack@p.iam.gserviceaccount.com"
    )
    error_message = "The receiver account must read the signing secret, and nothing else."
  }

  assert {
    condition = (
      google_cloud_tasks_queue_iam_member.slack_enqueuer.name == google_cloud_tasks_queue.app.name
      && google_cloud_tasks_queue_iam_member.slack_enqueuer.role == "roles/cloudtasks.enqueuer"
      && google_cloud_tasks_queue_iam_member.slack_enqueuer.member == "serviceAccount:slack@p.iam.gserviceaccount.com"
    )
    error_message = "The receiver account must add tasks to the queue of the app, and nothing more."
  }

  assert {
    condition = (
      google_service_account_iam_member.slack_acts_as_intake.service_account_id == "projects/p/serviceAccounts/intake@p.iam.gserviceaccount.com"
      && google_service_account_iam_member.slack_acts_as_intake.role == "roles/iam.serviceAccountUser"
      && google_service_account_iam_member.slack_acts_as_intake.member == "serviceAccount:slack@p.iam.gserviceaccount.com"
    )
    error_message = "The receiver account must act as the intake account only, never as the tasks account."
  }

  assert {
    condition = (
      google_service_account_iam_member.app_acts_as_tasks.service_account_id == "projects/p/serviceAccounts/tasks@p.iam.gserviceaccount.com"
      && google_service_account_iam_member.app_acts_as_tasks.member == "serviceAccount:app@p.iam.gserviceaccount.com"
    )
    error_message = "Only the app acts as the tasks account."
  }
}

# The two Cloud Tasks grants that are allowed: the receiver adds to the app queue, the app adds to the send queue.
# These checks pin what each grant says. They cannot see a third grant that someone adds (a test reads only the
# resources named here), so the CI step "Cloud Tasks roles are only the two that are allowed" counts the
# declarations of Cloud Tasks roles in infra/ and fails on any other.
run "dev_send_enqueuer" {
  assert {
    condition = (
      google_cloud_tasks_queue_iam_member.app_send_enqueuer.name == google_cloud_tasks_queue.send.name
      && google_cloud_tasks_queue_iam_member.app_send_enqueuer.name == "vivastack-invoice-dev-send"
      && google_cloud_tasks_queue_iam_member.app_send_enqueuer.location == "asia-northeast1"
      && google_cloud_tasks_queue_iam_member.app_send_enqueuer.role == "roles/cloudtasks.enqueuer"
      && google_cloud_tasks_queue_iam_member.app_send_enqueuer.member == "serviceAccount:app@p.iam.gserviceaccount.com"
    )
    error_message = "The app account must add tasks to the send queue, and to no other queue."
  }

  assert {
    condition     = google_cloud_tasks_queue_iam_member.slack_enqueuer.name == "vivastack-invoice-dev-app"
    error_message = "The receiver account must add tasks to the app queue only, never to the send queue."
  }

  assert {
    condition     = google_project_iam_member.app_firestore.role == "roles/datastore.user"
    error_message = "The project-wide role of the app must stay the Firestore role: an enqueuer role on the project would reach every queue."
  }
}

run "dev_deploy_account_reaches_only_the_services" {
  assert {
    condition = (
      google_cloud_run_v2_service_iam_member.deploy_developer.name == "vivastack-invoice-dev-app"
      && google_cloud_run_v2_service_iam_member.deploy_developer_receiver.name == "vivastack-invoice-dev-slack"
      && google_cloud_run_v2_service_iam_member.deploy_developer_receiver.role == "roles/run.developer"
      && google_cloud_run_v2_service_iam_member.deploy_developer_receiver.member == "serviceAccount:deploy@p.iam.gserviceaccount.com"
    )
    error_message = "The deploy account must be a Cloud Run developer of the receiver, on that service only."
  }

  assert {
    condition = (
      google_service_account_iam_member.deploy_acts_as_slack.service_account_id == "projects/p/serviceAccounts/slack@p.iam.gserviceaccount.com"
      && google_service_account_iam_member.deploy_acts_as_slack.role == "roles/iam.serviceAccountUser"
      && google_service_account_iam_member.deploy_acts_as_slack.member == "serviceAccount:deploy@p.iam.gserviceaccount.com"
      && google_service_account_iam_member.deploy_acts_as_app.service_account_id == "projects/p/serviceAccounts/app@p.iam.gserviceaccount.com"
    )
    error_message = "The deploy account must act as the receiver account to deploy the receiver, and as no other new account."
  }
}

# The names of the accounts are the ones that app/src/config/receiver-env.ts expects. The overrides above
# replace the emails, so the account_id values are checked here.
run "dev_service_account_ids" {
  assert {
    condition     = google_service_account.intake.account_id == "vivastack-invoice-dev-intake" && google_service_account.slack.account_id == "vivastack-invoice-dev-slack"
    error_message = "The intake and receiver accounts must be named vivastack-invoice-<env>-intake and -slack, as the receiver settings expect."
  }
}

# One condition only: each log-match condition is billed. Two filters in one condition cost nothing extra.
run "dev_alert_policy" {
  assert {
    condition     = length(google_monitoring_alert_policy.failures.conditions) == 1 && length(google_monitoring_alert_policy.failures.conditions[0].condition_matched_log) == 1
    error_message = "The alert must have exactly one log-match condition, to keep its cost down."
  }

  assert {
    condition = google_monitoring_alert_policy.failures.conditions[0].condition_matched_log[0].filter == join(" ", [
      "(resource.type=\"cloud_run_revision\"",
      "AND (resource.labels.service_name=\"vivastack-invoice-dev-app\" OR resource.labels.service_name=\"vivastack-invoice-dev-slack\")",
      "AND severity>=ERROR)",
      "OR (resource.type=\"cloud_run_revision\"",
      "AND resource.labels.service_name=\"vivastack-invoice-dev-app\"",
      "AND log_id(\"run.googleapis.com/requests\")",
      "AND httpRequest.requestUrl:\"/internal/\"",
      "AND httpRequest.userAgent:\"Google-Cloud-Tasks\"",
      "AND (httpRequest.status<200 OR httpRequest.status>=300))",
      "OR (resource.type=\"cloud_tasks_queue\"",
      "AND (resource.labels.queue_id=\"vivastack-invoice-dev-app\" OR resource.labels.queue_id=\"vivastack-invoice-dev-send\")",
      "AND jsonPayload.attemptResponseLog.status:*",
      "AND NOT jsonPayload.attemptResponseLog.status=\"OK\")",
    ])
    error_message = "The filter must match ERROR logs of both services, non-2xx answers of /internal/ to Cloud Tasks, and attempts of the app queue and the send queue that did not end with OK. Signature rejections (401 from other callers) must not match."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.failures.combiner == "OR"
      && google_monitoring_alert_policy.failures.enabled
      && google_monitoring_alert_policy.failures.notification_channels == tolist(["projects/vivastack-invoice-dev-000000/notificationChannels/1234567890123456789"])
    )
    error_message = "The alert must be enabled and notify the channel that the variable names."
  }

  # A task of the app queue is tried 5 times or more, until both limits are reached (within about 20 minutes), and
  # one of the send queue likewise within about 40 minutes (so it can notify twice). Without a limit, each try
  # notifies again.
  assert {
    condition = (
      length(google_monitoring_alert_policy.failures.alert_strategy) == 1
      && google_monitoring_alert_policy.failures.alert_strategy[0].notification_rate_limit[0].period == "1800s"
    )
    error_message = "The alert must send at most one notification per 30 minutes."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.failures.documentation[0].mime_type == "text/markdown"
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "メンション")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "1 日 20 件")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "前の通知")
      && !strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "gmail")
    )
    error_message = "The notice must say how to start again (mention again) and the notification limits, and must carry no address."
  }

  # Mentioning again is wrong for a failed send: it can overlap a request that is still running, or send again
  # what was already sent. The notice sends the reader to the cleanup first.
  assert {
    condition = (
      strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "/internal/tasks/send")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "/internal/tasks/decision")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "約 40 分")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "PAUSED")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "途中で止まった送信の片付け")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "infra/README.md")
    )
    error_message = "The notice must name the send queue and the tasks, say to wait about 40 minutes, to check that the queue is not PAUSED, and where the cleanup is."
  }

  # The ban comes before the way to start again, so that a reader in a hurry meets it first. The second part
  # (after the heading of the way to start again) says that mentioning again is only for a failed prepare.
  assert {
    condition = (
      strcontains(split("**再開の方法**", google_monitoring_alert_policy.failures.documentation[0].content)[0], "もう一度メンションしないでください")
      && !strcontains(split("**再開の方法**", google_monitoring_alert_policy.failures.documentation[0].content)[0], "もう一度メンションします")
      && strcontains(split("**再開の方法**", google_monitoring_alert_policy.failures.documentation[0].content)[1], "/internal/tasks/prepare")
      && strcontains(split("**再開の方法**", google_monitoring_alert_policy.failures.documentation[0].content)[1], "もう一度メンションします")
      && strcontains(google_monitoring_alert_policy.failures.documentation[0].content, "\n\n1. ")
    )
    error_message = "The notice must say not to mention again for the send queue before it says how to start again, and mention again only after a failed prepare. The numbered list must follow a blank line."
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

run "refuses_malformed_project_number" {
  command = plan

  variables {
    project_number = "123abc"
  }

  expect_failures = [var.project_number]
}

run "refuses_leading_zero_project_number" {
  command = plan

  variables {
    project_number = "012345678901"
  }

  expect_failures = [var.project_number]
}

run "refuses_zero_project_number" {
  command = plan

  variables {
    project_number = "0"
  }

  expect_failures = [var.project_number]
}

run "refuses_mismatched_project_number" {
  command = plan

  variables {
    project_number = "999999999999"
  }

  expect_failures = [google_cloud_run_v2_service.app, google_cloud_run_v2_service.receiver]
}

run "refuses_malformed_region" {
  command = plan

  variables {
    region = "asia-northeast"
  }

  expect_failures = [var.region]
}

run "refuses_malformed_allowed_channel_id" {
  command = plan

  variables {
    allowed_channel_id = "D0123456"
  }

  expect_failures = [var.allowed_channel_id]
}

run "refuses_malformed_gemini_model" {
  command = plan

  variables {
    gemini_model = "Gemini-Pro"
  }

  expect_failures = [var.gemini_model]
}

run "refuses_consecutive_dots_gemini_model" {
  command = plan

  variables {
    gemini_model = "gemini-3..5-flash"
  }

  expect_failures = [var.gemini_model]
}

run "refuses_trailing_symbol_gemini_model" {
  command = plan

  variables {
    gemini_model = "gemini-3.5-flash-"
  }

  expect_failures = [var.gemini_model]
}

run "refuses_zero_share_ttl_days" {
  command = plan

  variables {
    share_ttl_days = 0
  }

  expect_failures = [var.share_ttl_days]
}

run "refuses_too_large_share_ttl_days" {
  command = plan

  variables {
    share_ttl_days = 366
  }

  expect_failures = [var.share_ttl_days]
}

run "refuses_fractional_share_ttl_days" {
  command = plan

  variables {
    share_ttl_days = 30.5
  }

  expect_failures = [var.share_ttl_days]
}

run "refuses_latest_gemini_api_key_version" {
  command = plan

  variables {
    gemini_api_key_version = "latest"
  }

  expect_failures = [var.gemini_api_key_version]
}

run "refuses_latest_slack_bot_token_version" {
  command = plan

  variables {
    slack_bot_token_version = "latest"
  }

  expect_failures = [var.slack_bot_token_version]
}

run "refuses_latest_slack_signing_secret_version" {
  command = plan

  variables {
    slack_signing_secret_version = "latest"
  }

  expect_failures = [var.slack_signing_secret_version]
}

run "refuses_latest_drive_invoice_folder_id_version" {
  command = plan

  variables {
    drive_invoice_folder_id_version = "latest"
  }

  expect_failures = [var.drive_invoice_folder_id_version]
}

run "refuses_latest_spreadsheet_id_version" {
  command = plan

  variables {
    spreadsheet_id_version = "latest"
  }

  expect_failures = [var.spreadsheet_id_version]
}

run "refuses_latest_gmail_credentials_version" {
  command = plan

  variables {
    gmail_credentials_version = "latest"
  }

  expect_failures = [var.gmail_credentials_version]
}

run "refuses_latest_mail_signature_version" {
  command = plan

  variables {
    mail_signature_version = "latest"
  }

  expect_failures = [var.mail_signature_version]
}

run "refuses_malformed_alert_notification_channel" {
  command = plan

  variables {
    alert_notification_channel = "me@example.com"
  }

  expect_failures = [var.alert_notification_channel]
}

run "refuses_alert_notification_channel_of_another_project" {
  command = plan

  variables {
    alert_notification_channel = "projects/vivastack-invoice-prod-000000/notificationChannels/1234567890"
  }

  expect_failures = [var.alert_notification_channel]
}

run "refuses_alert_notification_channel_without_number" {
  command = plan

  variables {
    alert_notification_channel = "projects/vivastack-invoice-dev-000000/notificationChannels/"
  }

  expect_failures = [var.alert_notification_channel]
}

run "refuses_alert_notification_channel_with_trailing_text" {
  command = plan

  variables {
    alert_notification_channel = "projects/vivastack-invoice-dev-000000/notificationChannels/123/extra"
  }

  expect_failures = [var.alert_notification_channel]
}
