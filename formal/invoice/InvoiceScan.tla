---- MODULE InvoiceScan ----
EXTENDS Integers

VARIABLES scan, quotaUsed, authValid, hasQrContext

vars == <<scan, quotaUsed, authValid, hasQrContext>>

Init ==
  /\ scan = "idle"
  /\ quotaUsed = 0
  /\ authValid = TRUE
  /\ hasQrContext = FALSE

ScanLeftQr ==
  /\ scan = "idle"
  /\ scan' = "qr_partial"
  /\ UNCHANGED <<quotaUsed, authValid, hasQrContext>>

ScanRightQr ==
  /\ scan = "qr_partial"
  /\ scan' = "qr_ready"
  /\ hasQrContext' = TRUE
  /\ UNCHANGED <<quotaUsed, authValid>>

ApplyQrOffline ==
  /\ scan = "qr_ready"
  /\ scan' = "done"
  /\ UNCHANGED <<quotaUsed, authValid, hasQrContext>>

StartAiUpload ==
  /\ scan \in {"idle", "qr_ready"}
  /\ scan' = "ai_uploading"
  /\ UNCHANGED <<quotaUsed, authValid, hasQrContext>>

AiRejectAuth ==
  /\ scan = "ai_uploading"
  /\ ~authValid
  /\ scan' = "auth_expired"
  /\ UNCHANGED <<quotaUsed, authValid, hasQrContext>>

AiRejectQuota ==
  /\ scan = "ai_uploading"
  /\ authValid
  /\ quotaUsed = 2
  /\ scan' = "quota_exceeded"
  /\ UNCHANGED <<quotaUsed, authValid, hasQrContext>>

AiSucceed ==
  /\ scan = "ai_uploading"
  /\ authValid
  /\ quotaUsed < 2
  /\ scan' = "done"
  /\ quotaUsed' = quotaUsed + 1
  /\ UNCHANGED <<authValid, hasQrContext>>

AccessExpire ==
  /\ scan \in {"idle", "qr_ready"}
  /\ authValid
  /\ authValid' = FALSE
  /\ UNCHANGED <<scan, quotaUsed, hasQrContext>>

ReLoginAccess ==
  /\ scan = "auth_expired"
  /\ scan' = "idle"
  /\ authValid' = TRUE
  /\ hasQrContext' = FALSE
  /\ UNCHANGED <<quotaUsed>>

ResetScan ==
  /\ scan \in {"done", "quota_exceeded"}
  /\ scan' = "idle"
  /\ hasQrContext' = FALSE
  /\ UNCHANGED <<quotaUsed, authValid>>

Done ==
  /\ scan \in {"done", "quota_exceeded"}
  /\ UNCHANGED vars

Next ==
  \/ ScanLeftQr
  \/ ScanRightQr
  \/ ApplyQrOffline
  \/ StartAiUpload
  \/ AiRejectAuth
  \/ AiRejectQuota
  \/ AiSucceed
  \/ AccessExpire
  \/ ReLoginAccess
  \/ ResetScan
  \/ Done

QuotaNeverExceedsLimit == quotaUsed <= 2
AuthFailureNeverConsumesQuota == (scan = "auth_expired") => ~authValid
QrReadyHasContext == (scan = "qr_ready") => hasQrContext
====
