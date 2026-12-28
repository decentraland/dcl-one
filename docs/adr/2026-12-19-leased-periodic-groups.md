# Periodic groups with independent fleet leases

A deployment may replace several periodic tasks with one dispatcher. Older
replicas still compete for the original lease names. Taking one new lease
for the whole group would allow both generations to run the same operation.

Register each operation with its existing name and eligibility through
`Jobs::spawn_leased_group`. The dispatcher polls independent futures on
one local task. Each operation owns its own schedule, backoff, fence and
cancellation context. A pass sets its own time limits and must yield during
long work. Blocking the executor would delay siblings. An ineligible
operation remains visible even if the group starts no task.

Fleet reports include the dispatcher and its operations. Operations keep
their original metrics and lease names. The number of reported names can
therefore grow while the number of standalone schedules falls. A rollback
can resume the original periodic tasks using the same lease names.
