# Plans

Changes decided on and not made yet. Unlike `known-issues.md`, nothing here is a bug: what the code does now is what it says it does, and is meant to be changed. Remove an entry in the same commit that makes the change.

## Timers that come round when they are set to, not at the loop's nearest look

**Now:** `ScheduleMessageLoop` looks at every user's timer once every `schedule_min_recalculate_seconds` (the shortest timer a user may set, 300 s by default) and solves for those whose timer has come round, with half a look of slack (`timer_due`). So a timer comes round at the look nearest to it: one that is a whole number of looks keeps to the second, and any other is kept only roughly -- 450 s with looks every 300 s comes round after 300 s or 600 s. The Discord message, the page's header and the page's settings say so: "about every 7.5 min" (`timer_is_exact` in `src/modules/schedule_provider.py`), and the settings' hint says the bot looks every 5 min.

**Why change it:** a user setting 450 s gets something else, and is told "about" rather than what they set.

**The change:** schedule each user's next solve for when their timer comes round -- a timer of their own on the event loop (`loop.call_at`), or one queue ordered by when each is due that the loop sleeps on until the first -- re-armed after every attempt, solve or failure, whoever made it, and when the user changes their timer. The fixed look, its slack and `timer_is_exact` then go, and the texts drop "about". The shortest timer an operator allows stays, as the most solving one user may cost.
