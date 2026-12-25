locals {
  run_logs = "resource.type=\"cloud_run_revision\""

  # Logging queries bind OR tighter than AND, so every group is in parentheses.
  failure_filter = join(" ", [
    # An ERROR from either service. A 5xx answer is logged as ERROR too, so this covers a failed intake.
    "(${local.run_logs}",
    "AND (resource.labels.service_name=\"${google_cloud_run_v2_service.app.name}\" OR resource.labels.service_name=\"${google_cloud_run_v2_service.receiver.name}\")",
    "AND severity>=ERROR)",
    # Cloud Tasks reached the app, and the app did not accept the task (a 4xx is logged as WARNING only).
    # Every path under /internal/ counts, so a 403 on a path that is neither prepare nor decision (a hijacked
    # receiver trying one) and a 4xx of a task of a later slice (send) are seen too. Other callers are left out:
    # the URL is public, and anyone can get a 401 from it. The User-Agent is matched as a substring, so that a
    # version added to it does not silently stop the match.
    # Known limit: the User-Agent can be forged. Someone who sends such calls all day uses up the
    # notifications (one per 30 minutes, 20 per day) and can hide a real failure among them.
    "OR (${local.run_logs}",
    "AND resource.labels.service_name=\"${google_cloud_run_v2_service.app.name}\"",
    "AND log_id(\"run.googleapis.com/requests\")",
    "AND httpRequest.requestUrl:\"/internal/\"",
    "AND httpRequest.userAgent:\"Google-Cloud-Tasks\"",
    "AND (httpRequest.status<200 OR httpRequest.status>=300))",
    # An attempt of either queue (the app's and the send queue) that did not end with OK, from the log of Cloud Tasks
    # itself. It also shows a task that never reached the app (no connection, or no instance in time), which leaves
    # no log of the app. Both queues are in one group of this one condition, so the cost does not change.
    # The field must exist: NOT alone would match every other entry of the queue.
    "OR (resource.type=\"cloud_tasks_queue\"",
    "AND (resource.labels.queue_id=\"${google_cloud_tasks_queue.app.name}\" OR resource.labels.queue_id=\"${google_cloud_tasks_queue.send.name}\")",
    "AND jsonPayload.attemptResponseLog.status:*",
    "AND NOT jsonPayload.attemptResponseLog.status=\"OK\")",
  ])
}

# Tells a person when a request cannot reach the preview, because nothing else shows it: the receiver has
# already answered Slack with 200. The only way to start again is to mention the bot once more.
#
# One log-match condition, because each condition is billed. A rejected signature (401, WARNING) is not
# matched: it is not a failure of ours, and the person who got no reply will notice.
#
# The notification channel is not managed here. A google_monitoring_notification_channel (resource or data)
# would keep its email address in the state, which the plan account can read. The ID comes from a variable.
resource "google_monitoring_alert_policy" "failures" {
  display_name = "${local.name_prefix}-failures"
  combiner     = "OR"
  enabled      = true
  severity     = "ERROR"

  conditions {
    display_name = "Errors of the app or the receiver, or a task that the app did not accept"

    condition_matched_log {
      filter = local.failure_filter
    }
  }

  alert_strategy {
    # A failing task of the app queue is tried 5 times or more, until both limits of the queue are reached (within
    # about 20 minutes), and one of the send queue likewise within about 40 minutes (so it can notify twice).
    # Without a limit, each try would notify again.
    # A log-based policy needs this value.
    notification_rate_limit {
      period = "1800s"
    }
  }

  notification_channels = [var.alert_notification_channel]

  documentation {
    mime_type = "text/markdown"
    subject   = "${local.name_prefix}: 請求書の依頼の処理に失敗した可能性があります"
    content   = <<-EOT
      本体（`${google_cloud_run_v2_service.app.name}`）か受け口（`${google_cloud_run_v2_service.receiver.name}`）がエラーを記録したか、Cloud Tasks から本体への依頼が届かなかったか、受け付けられませんでした。Cloud Tasks の再試行で、後から成功していることもあります。

      **確かめ方**：Cloud Logging で、前の通知の時刻から今までの、両方のサービスの `severity>=ERROR` と、本体の `/internal/` への 2xx 以外のリクエストと、キュー（`resource.type="cloud_tasks_queue"`）の `attemptResponseLog.status` が `OK` でないログを見ます。通知は 30 分に 1 回、1 日 20 件までなので、間に起きた別の失敗は通知されません。両方のサービスのログに依頼文は出ません。

      **送信のキュー（`${google_cloud_tasks_queue.send.name}`）か、`/internal/tasks/decision`・`/internal/tasks/send` の失敗のときは、もう一度メンションしないでください。** 処理中の依頼と重なるか、送信済みのものを送り直すおそれがあります。

      1. 再試行が終わるまで待ちます。送信のキューは、最初の実行から最長で約 40 分です。
      2. それでも終わらなければ、`infra/README.md` の「途中で止まった送信の片付け」を見ます。
      3. 送信のキューが `PAUSED`（止めた状態）でないかを確かめます。止まっていると、タスクは実行されず、失敗も起きません。

      **再開の方法**：依頼の準備（`/internal/tasks/prepare`）が失敗したときだけ、依頼した人が Slack でもう一度メンションします（新しい依頼になります）。Cloud Tasks の再試行が尽きた依頼は、自動では再開しません。
    EOT
  }

  depends_on = [google_project_service.this]
}
