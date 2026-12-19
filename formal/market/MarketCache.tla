---- MODULE MarketCache ----
EXTENDS Integers

VARIABLES pinned, active, evictedByLru, manualOnly, backfill, attempts

vars == <<pinned, active, evictedByLru, manualOnly, backfill, attempts>>

Init ==
  /\ pinned \in {TRUE, FALSE}
  /\ active = TRUE
  /\ evictedByLru = FALSE
  /\ manualOnly = FALSE
  /\ backfill = "pending"
  /\ attempts = 0

LruEvict ==
  /\ active
  /\ ~pinned
  /\ active' = FALSE
  /\ evictedByLru' = TRUE
  /\ UNCHANGED <<pinned, manualOnly, backfill, attempts>>

QueryRevive ==
  /\ ~active
  /\ evictedByLru
  /\ ~manualOnly
  /\ active' = TRUE
  /\ evictedByLru' = FALSE
  /\ UNCHANGED <<pinned, manualOnly, backfill, attempts>>

ManualPause ==
  /\ active
  /\ ~pinned
  /\ active' = FALSE
  /\ evictedByLru' = FALSE
  /\ manualOnly' = TRUE
  /\ UNCHANGED <<pinned, backfill, attempts>>

BackfillSuccess ==
  /\ active
  /\ backfill = "pending"
  /\ backfill' = "done"
  /\ attempts' = 0
  /\ UNCHANGED <<pinned, active, evictedByLru, manualOnly>>

BackfillFailRetry ==
  /\ active
  /\ backfill = "pending"
  /\ attempts < 2
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<pinned, active, evictedByLru, manualOnly, backfill>>

BackfillFailMax ==
  /\ active
  /\ backfill = "pending"
  /\ attempts = 2
  /\ attempts' = 3
  /\ backfill' = "failed"
  /\ UNCHANGED <<pinned, active, evictedByLru, manualOnly>>

Done ==
  /\ UNCHANGED vars

Next ==
  \/ LruEvict
  \/ QueryRevive
  \/ ManualPause
  \/ BackfillSuccess
  \/ BackfillFailRetry
  \/ BackfillFailMax
  \/ Done

PinnedNeverEvicted == pinned => (active /\ ~evictedByLru)
ManualPauseNeverAutoRevives == manualOnly => ~evictedByLru
FailedRequiresMaxAttempts == (backfill = "failed") => (attempts = 3)
DoneResetsAttempts == (backfill = "done") => (attempts = 0)
====
