# 2026-12-18 Amplify deploy log

## Summary

- AWS Budgets: created two monthly cost budgets with email alerts for `minkyuthebuilder@gmail.com`.
- Preview deploy (`aws amplifygen3 deploy`): **failed** during app creation because the account reached its Amplify Gen 3 app limit. No app, deployment, or URL was created.
- Production deploy was not run.

## AWS Budgets

### Existing-budget check

Command:

```bash
aws budgets describe-budgets --account-id "$(aws sts get-caller-identity --query Account --output text)" --region us-east-1 --output json
```

Result: no existing budgets (response body was `{}`; no budget names were returned). No existing `$5` or `$20` budgets were skipped because none existed.

### Created budgets

Both use the US East (N. Virginia) Budgets endpoint (`us-east-1`), `TimeUnit: MONTHLY`, `BudgetType: COST`, currency USD, and a `100%` ACTUAL notification to `minkyuthebuilder@gmail.com`.

1. `fogdrill-monthly-5`
   - Limit: `5.0 USD` / month
   - Notification: `ACTUAL`, `GREATER_THAN`, threshold `100%`
   - Subscriber: `EMAIL` -> `minkyuthebuilder@gmail.com`

   Command:

   ```bash
   aws budgets create-budget --account-id "$(aws sts get-caller-identity --query Account --output text)" --region us-east-1 \
     --budget '{"BudgetName":"fogdrill-monthly-5","BudgetLimit":{"Amount":"5","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
     --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"minkyuthebuilder@gmail.com"}]}]'
   ```

2. `fogdrill-monthly-20`
   - Limit: `20.0 USD` / month
   - Notification: `ACTUAL`, `GREATER_THAN`, threshold `100%`
   - Subscriber: `EMAIL` -> `minkyuthebuilder@gmail.com`

   Command:

   ```bash
   aws budgets create-budget --account-id "$(aws sts get-caller-identity --query Account --output text)" --region us-east-1 \
     --budget '{"BudgetName":"fogdrill-monthly-20","BudgetLimit":{"Amount":"20","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
     --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"minkyuthebuilder@gmail.com"}]}]'
   ```

### Verification

- `aws budgets describe-budgets --account-id <account-id> --region us-east-1 --output json`
  - Returned both budgets: `fogdrill-monthly-5` (`5.0 USD`, `MONTHLY`, `COST`) and `fogdrill-monthly-20` (`20.0 USD`, `MONTHLY`, `COST`).
  - Both had `HealthStatus.Status: HEALTHY` and `ActualSpend.Amount: 0.0`.
- `aws budgets describe-notifications-for-budget` for each budget returned:
  - `ACTUAL`, `GREATER_THAN`, `Threshold: 100.0`, `NotificationState: OK`
- `aws budgets describe-subscribers-for-notification` for each budget returned:
  - `SubscriptionType: EMAIL`, `Address: minkyuthebuilder@gmail.com`

## Preview deploy

Command (no `-e production`; default `preview`):

```bash
aws amplifygen3 deploy
```

Result:

```text
Deploying to App "fogdrill"
→ App "fogdrill" not found in account <account-id>; creating it...
→ Creating IAM roles for "fogdrill"...
Waiting for IAM role to become available...
Failed to create app: You've reached the maximum number of apps for your account. Contact AWS Support for more information.
No deployment was created. Request ID: 487e0f3a-bf18-495c-8334-5504ab7e081c
```

- Generated app name: none (`fogdrill` app creation failed).
- Deployment URL: none.
- Preview deployment: failed; no deployment was created.
- Production deployment: not run.
- Per skill troubleshooting guidance (`references/troubleshooting-errors.md`), do not retry `create` for this error; if the account has an app that is no longer needed, ask the user before deleting it, otherwise contact AWS Support.

## Post-deploy status checks

Command:

```bash
aws amplifygen3 app list
```

Result:

```text
No apps found in this account and region.
Create one with 'aws amplifygen3 create'.
```

Commands:

```bash
aws amplifygen3 app get --app fogdrill
aws amplifygen3 app get
```

Result for both:

```text
App 'fogdrill' not found.
```

- App status: not found / no app in `us-east-2`.
- BCU usage: unavailable because no Amplify Gen 3 app exists in this account and region (so there is no app `Backend.DatabaseUsage` to read).

## Service Quotas increase requests (us-east-2)

All requests used:

```bash
aws service-quotas request-service-quota-increase --region us-east-2 --service-code amplifygen3 --quota-code <quota-code> --desired-value <value>
```

| Quota | QuotaCode | Requested | Result | Request ID | Status |
|---|---|---:|---|---|---|
| Max apps per account | `L-437F4782` | 5 | Rejected before creating a request: `IllegalArgumentException: You must provide a quota value greater than the default quota value of 25.0` | none | no request created |
| Max backends per account | `L-738850BC` | 5 | Request created, then auto-denied | `c2fbf9b9a0da4b5999aad6fbaed0ff2cCj3zlS5j` | `NOT_APPROVED` |
| Max branches per account | `L-20CC3CA3` | 10 | Request created, then auto-denied | `4b01dae5b2f04e83a3eb54ff1248da4eYSxFeRtn` | `NOT_APPROVED` |
| Max concurrent deployments per account | `L-57ECCF23` | 2 | Rejected before creating a request: `IllegalArgumentException: You must provide a quota value greater than the default quota value of 5.0` | none | no request created |

- Initial statuses for the two created requests were `PENDING`; re-querying with `aws service-quotas get-requested-service-quota-change` showed both `NOT_APPROVED` (`LastUpdated`: `2026-12-18T12:36:31.650000-05:00` and `2026-12-18T12:36:32.201000-05:00`).
- Current quota values re-queried in `us-east-2` after the requests:
  - `L-437F4782` Max apps per account: `0.0`
  - `L-738850BC` Max backends per account: `0.0`
  - `L-20CC3CA3` Max branches per account: `0.0`
  - `L-57ECCF23` Max concurrent deployments per account: `0.0`
- AWS default quota values returned by `get-aws-default-service-quota`: apps `25.0`, backends `2.0`, branches `10.0`, concurrent deployments `5.0`.
- No quota values changed; all four remain at `0.0`.

## AWS Support case attempts

Command (run to select the appropriate service code and category for an account/quota issue):

```bash
aws support describe-services --region us-east-1 --output json
```

Result:

```text
aws: [ERROR]: An error occurred (SubscriptionRequiredException) when calling the DescribeServices operation: Amazon Web Services Premium Support Subscription is required to use this service.
```

- **Case ID: none.** No Support case was created; a case ID does not exist.
- `aws support describe-services` is unavailable on this account because it requires a paid AWS Premium Support subscription, so the service/category codes could not be retrieved through the API and `aws support create-case` could not be used.
- Per the aws-amplify skill (`references/troubleshooting.md`), the free Basic support plan cannot open a support case; without a paid support plan, an issue report is the available path.
- Additional quota evidence for the case:
  - `aws service-quotas list-service-quotas --service-code amplifygen3 --region <region>` returned `Max apps per account` (`L-437F4782`, adjustable) = `0.0` in `us-east-1`, `us-west-2`, `eu-west-1`, and `us-east-2`; default is `25.0`.
  - `ap-northeast-2` returned `NoSuchResourceException`: Amplify Gen 3 quotas are not available in that Region.
- Next action: use an account with a paid AWS Support plan (or create the case through the AWS Support Center console if available), using the prepared case details below.

Prepared case details:

- Subject: `Amplify Gen 3 quotas are 0 in all regions - cannot create first app`
- Body: New account, Amplify Basic plan activated 2026-12-17. No apps exist in any region checked. `amplifygen3` Max apps quota (`L-437F4782`) is applied as `0.0` in `us-east-2`, `us-east-1`, `us-west-2`, and `eu-west-1` (default `25`); Max backends (`L-738850BC`), Max branches (`L-20CC3CA3`), and Max concurrent deployments (`L-57ECCF23`) are also `0.0` in `us-east-2`. Creating an app via CLI (`aws amplifygen3 deploy`) and via the Gen3 console both fail with "You've reached the maximum number of apps for your account." Service Quotas increase requests were rejected. Please enable/apply the default Amplify Gen 3 quotas for this account, at least in `us-east-2`.
