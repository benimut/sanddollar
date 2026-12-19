---- MODULE LedgerEngine ----
EXTENDS Integers

VARIABLES cash, fxBal, hasLastRate, lots, splitDone, phase

vars == <<cash, fxBal, hasLastRate, lots, splitDone, phase>>

Init ==
  /\ cash = 1
  /\ fxBal = 0
  /\ hasLastRate = FALSE
  /\ lots = 0
  /\ splitDone = FALSE
  /\ phase = "ready"

DepositTwd ==
  /\ phase = "ready"
  /\ cash < 2
  /\ cash' = cash + 1
  /\ UNCHANGED <<fxBal, hasLastRate, lots, splitDone, phase>>

ExchangeTwdToUsd ==
  /\ phase = "ready"
  /\ cash > 0
  /\ fxBal < 1
  /\ cash' = cash - 1
  /\ fxBal' = fxBal + 1
  /\ hasLastRate' = TRUE
  /\ UNCHANGED <<lots, splitDone, phase>>

BuyStock ==
  /\ phase = "ready"
  /\ lots < 2
  /\ cash > -1
  /\ cash' = cash - 1
  /\ lots' = lots + 1
  /\ UNCHANGED <<fxBal, hasLastRate, splitDone, phase>>

StockSplit ==
  /\ phase = "ready"
  /\ lots = 1
  /\ ~splitDone
  /\ lots' = 2
  /\ splitDone' = TRUE
  /\ UNCHANGED <<cash, fxBal, hasLastRate, phase>>

SellStock ==
  /\ phase = "ready"
  /\ lots > 0
  /\ cash < 2
  /\ lots' = lots - 1
  /\ cash' = cash + 1
  /\ UNCHANGED <<fxBal, hasLastRate, splitDone, phase>>

RejectOversell ==
  /\ phase = "ready"
  /\ lots = 0
  /\ phase' = "blocked"
  /\ UNCHANGED <<cash, fxBal, hasLastRate, lots, splitDone>>

RecoverFromBlock ==
  /\ phase = "blocked"
  /\ phase' = "ready"
  /\ UNCHANGED <<cash, fxBal, hasLastRate, lots, splitDone>>

Done ==
  /\ phase = "ready"
  /\ UNCHANGED vars

Next ==
  \/ DepositTwd
  \/ ExchangeTwdToUsd
  \/ BuyStock
  \/ StockSplit
  \/ SellStock
  \/ RejectOversell
  \/ RecoverFromBlock
  \/ Done

NoOversell == lots >= 0
FxRatePreserved == (fxBal > 0) => hasLastRate
NoNegativeCash == cash >= 0
====
