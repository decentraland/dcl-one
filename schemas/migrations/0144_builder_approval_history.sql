-- running build: builder.collection_events.collection_events_type_check All existing event types remain valid.
ALTER TABLE IF EXISTS builder.collection_events
    DROP CONSTRAINT IF EXISTS collection_events_type_check;
ALTER TABLE IF EXISTS builder.collection_events
    ADD CONSTRAINT collection_events_type_check
        CHECK (type IN ('collection.published', 'review.human_required', 'review.automated_started',
               'review.automated_passed', 'review.automated_rejected', 'review.automated_error',
               'review.approval_requested', 'review.appeal_requested', 'review.assigned', 'review.approved', 'review.rejected',
               'changes.submitted', 'review.comment'));
