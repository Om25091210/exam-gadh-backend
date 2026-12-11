# Push notifications (FCM)

- Phones register their FCM token with `POST /v1/notifications/devices` after sign-in (`DELETE` on sign-out).
- The server sends through FCM HTTP v1. Set `FCM_SERVICE_ACCOUNT_JSON` (service-account key JSON, or its base64) on the API container. Without it nothing is pushed and the in-app inbox keeps working.
- Pushed kinds: result_ready, live_test, doubt_answered, announcement, plan_expiring, study_plan_ready, daily_quiz, morning_nudge. `study_time` stays a local alarm on the phone.
- `daily_quiz`: sent to every active student when the admin sets today's quiz (or when a scheduled quiz's day starts). Only premium students can start it (`PAYMENT_REQUIRED` otherwise; `GET /v1/daily-quiz` returns `locked`).
- `morning_nudge`: one message to everyone from 10:00 IST (job catches up until 12:00); wording rotates by weekday (`MORNING_MESSAGES`). Both are deduped per day, so repeats and multiple servers never double-send.
