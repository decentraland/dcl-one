# Rental offer deadlines and ownership

Offer availability depends on a clock and on published asset rights. The
clock can advance without any event. An open offer past its deadline reads
as cancelled, including in filters, pagination and price counts. The
effective update time includes the deadline. Executed rentals keep their
existing tenant, extension and claim rules.

PostgreSQL continues to enforce one stored open listing per asset. Relisting
closes an expired predecessor in the insert transaction. A duplicate
signature or any other error rolls the entire operation back. Rewind
processing also retires expired blockers before reopening a listing.

Index changes and listing writes record affected listing IDs in
`signatures.rental_recheck`. The existing LAND owner processes a bounded series of
batches after a successful pass. A newer revision survives acknowledgement
of an earlier one. The consumer rechecks the publication under lock and
commits each batch with its cancellations. Unpublished custody evidence
cannot authorize a transfer. A matching indexed rent still wins.

Apply the additive schema first. Roll out index workers before retiring
the last old API worker. Verify that each served LAND network has an
upgraded index owner and monitor pending rows and reconciliation errors.
Readers that query the base table directly must use the effective status
for offer availability. For rollback, restore the old API worker before
rolling back index workers. The additive objects can stay installed.
