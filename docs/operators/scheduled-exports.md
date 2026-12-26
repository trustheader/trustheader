---
kind: guide
reader: user
---

# Create and manage scheduled exports

Use **Automation → Scheduled exports** when you want durable reports generated repeatedly for one
monitored domain or for all monitored domains. Use [Data export](bulk-data-export.md) for a one-off
download instead.

## Create a schedule

1. Open **Scheduled exports** and choose **Create schedule**.
2. Select **All monitored domains** or **One monitored domain**. For one domain, enter the monitored
   policy domain.
3. Choose a daily, weekly or monthly cadence, its interval, UTC time and first reporting date.
4. Choose **Create schedule**.

A day interval is from 1 through 31. A week or month interval is from 1 through 12. Weekly schedules
also require a weekday; monthly schedules use a day from 1 through 28. Creation establishes the
first reporting boundary and enables the schedule.

Completed output can include technical, stakeholder, CSV and JSON artifacts. Select a schedule to
show only its completed files, then choose a filename to download it. Selecting or downloading a file
does not change the schedule or its domain scope.

## Pause and resume

Select the schedule under **Report schedules**, then use **Pause schedule**. Pausing prevents future
reports; it does not remove reports already produced. The control changes to **Resume schedule** so
the same cadence can be enabled again.

Use **Refresh** to reload schedules and completed files after a change. Refresh does not run a
schedule early.

## Remove

Select **Remove schedule**, then choose **Remove schedule** in the confirmation or **Cancel** to keep
it. Focus starts on **Cancel** and returns to the removal control when you cancel. Removal permanently
stops future reports.
Already-generated download files are no longer available through that schedule after it is removed.
Removing a schedule does not remove monitored domains or report data from the product.
