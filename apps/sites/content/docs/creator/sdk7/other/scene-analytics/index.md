> Track player visits, engagement, and retention for your published scenes

# Scene Analytics

As a creator, it's very valuable to track player visits and the way in which players interact with your scene. Instead of assuming, you can obtain real data and make informed decisions while iterating on your designs.

The [Creator Hub](https://decentraland.org/create) includes an **Analytics** section with detailed metrics for every scene you publish or have permissions on. You don't need to add anything to your scene, this data is collected automatically for all published scenes.

<!--
![ ](../../images/editor/analytics/analytics-list.png)
-->


> [!NOTE]
> **📔 Note**: Analytics data is updated once a day. Only the owners and operators of a scene can view its data.


## View your scene's analytics

1. Open the Creator Hub and sign in with your account.
2. Select **Places** in the sidebar. You'll see a list of all the published scenes you own or operate, with last week's visitors for each.
3. Click on a scene to open its page, then select **Analytics** under **Performance** for the full set of metrics, organized into tabs.

Data is tracked per scene. If a World contains multiple scenes, each scene appears as a separate entry in the list, with its own metrics.

Worlds and LAND you can publish to but that have no scene published yet are listed after the scenes, marked **nothing published**. Click one to open its World or LAND page, where you edit its settings and collaborators. They are read after the scenes, so they appear a moment later; if they can't be read, the list says so and offers **Try again**.

## The places list

The list shows one row per scene, with the following fields:

- **Your role**: Owner, Collaborator (a World you may publish to), Streamer (a World you may only stream to), LAND manager, Tenant (LAND you rent), Lessor (LAND you rent out), or Admin (a scene whose owner made you one of its admins).
- **Visitors, last full week**: Distinct users who visited your scene in the last full week (Monday to Sunday, UTC) of the daily export, and the change from the week before. The note under the list names that week. It is not a rolling 7 days: distinct visitors can't be added up day by day.
- **Now**: People in the scene right now.

Click a row to open its place page. You can filter the list to Worlds, Genesis City or your pinned scenes, sort it, search by name, and pin the scenes you care about most to the top. A row's **⋮** menu opens the World or LAND page and unpublishes the scene. Unpublish is offered to the owner, a LAND manager and a tenant; not to a World collaborator, a streamer, a scene admin, or a lessor, who can't publish there while the LAND is rented out.

## The place page

Click on any scene in the list to open its page. The buttons at the top of the page jump into the scene, copy its URL and create an event for it. Its **Overview** shows the same headline numbers, where the scene is published, when it was last published, and whether it runs a Multiplayer Server.

Select **Analytics** under **Performance** for the full set of metrics, organized into tabs. Use the **Date Range** selector to compute them over the last 30 or 60 days.

Week-by-week charts, such as the retention cohorts, weekly active users, and socially engaged visitors, always cover the last 16 complete weeks, whatever date range you pick.

A metric that has no data yet shows a dash (`-`) instead of a number.

The metrics are organized into four tabs.

### Overview

A snapshot of your scene's growth, engagement, and user retention.

- **Total Visits**: Every visit to your scene, including repeat visits by the same user.
- **Unique Visits**: Distinct users who visited your scene, counted once each.
- **New Users**: Users who visited your scene for the first time.
- **Concurrent Users**: The highest number of users in your scene at the same time.
- **Revenue**: MANA earned in your scene.
- **Day 7 Retention**: The percentage of new users who returned to your scene at least once over the 7 days after their first visit.
- **Median Playtime**: Median time each user spends in your scene per day: half of the daily visits are longer, half shorter.
- **AFK Time**: Average time users spend in your scene without interacting.
- **Desktop / Mobile**: Users who visited your scene from a desktop or mobile client.

### Visits

How many users visited your scene, and how many were new or returning visitors.

- **Unique Visits in the Last 60 Days**: Unique visitors, broken down by platform (all platforms, desktop, and mobile). Users are deduplicated across platforms: someone who plays on both desktop and mobile is counted once in the all platforms total and once in each platform's total.
- **Weekly Active Users**: Unique active users during each week.
- **Weekly Users Flow**: How your weekly users split between:
  - **New Users**: Users who visited your scene for the first time.
  - **Returned Users**: Users who visited last week and came back this week.
  - **Reactivated Users**: Users who had stopped visiting and returned this week.

### Engagement

How users engage with your scene once they're in it.

- **Average Daily Playtime**: Average time each user spends in your scene on a single visit, with a week-by-week chart and the change against the previous week.
- **Average Weekly Playtime**: Average time each user spends in your scene per week.
- **Social Interactions**: Three social signals, shown both as weekly totals and as the share of that week's visitors who did each thing:
  - **Messages Sent**: Chat messages sent by visitors in your scene.
  - **Emotes Played**: Emotes played by visitors in your scene.
  - **New Friendships**: Friend requests accepted between visitors in your scene.

### Retention

The percentage of users who return after their first session.

- **Platforms**: Your 60-day rolling average retention, compared across desktop and mobile.
- **Day 7 Retention by Cohort Week**: The percentage of users who returned at least once over the 7 days after their first visit, grouped by the week they first jumped into your scene. The chart draws a 20% benchmark line as a healthy reference value.
- **Weekly Churn Rate**: The percentage of active users from the previous week who did not return this week.
