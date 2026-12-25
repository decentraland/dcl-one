SELECT e.id,
       e.collection_id,
       e.type,
       e.actor,
       e.actor_address,
       e.payload,
       e.created_at AT TIME ZONE 'UTC' AS created_at,
       -- A late parent or decision brings the older request into the next walk.
       GREATEST(e.created_at, c.updated_at, next_stage.created_at) AT TIME ZONE 'UTC' AS changed_at
FROM collection_events e
LEFT JOIN collections c ON c.id = e.collection_id
-- The node has no approval worker for legacy requests. Import only closed history.
LEFT JOIN LATERAL (
    SELECT n.type, n.created_at, n.actor, n.payload
    FROM collection_events n
    WHERE e.type = 'review.approval_requested'
      AND n.collection_id = e.collection_id
      AND (n.created_at, n.id) > (e.created_at, e.id)
      AND n.type NOT IN ('review.assigned', 'review.comment', 'review.approval_declined')
    ORDER BY n.created_at, n.id
    LIMIT 1
) next_stage ON true
WHERE e.type <> 'review.approval_requested'
   OR (e.actor = 'system' AND next_stage.type IN ('review.approved', 'review.rejected')
       AND next_stage.actor IN ('creator', 'curator', 'validator', 'system')
       AND jsonb_typeof(next_stage.payload) = 'object')
