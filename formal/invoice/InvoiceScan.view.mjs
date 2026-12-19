export const title = "Sand Dollar 發票掃描與 AI 配額狀態機 InvoiceScan";

export const colors = {
  離線掃碼: "teal",
  雲端辨識: "blue",
  異常攔截: "orange",
  完成: "purple",
};

export const state = (v) => {
  switch (v.scan) {
    case "idle":
      return "待機準備掃描";
    case "qr_partial":
      return "已掃單側QR";
    case "qr_ready":
      return "雙QR離線解碼完成";
    case "ai_uploading":
      return "上傳AI辨識中";
    case "auth_expired":
      return "Access認證過期401";
    case "quota_exceeded":
      return "每日配額已滿429";
    case "done":
      return "已帶入記帳表單";
    default:
      return v.scan;
  }
};

export const group = (v) => {
  if (v.scan === "auth_expired" || v.scan === "quota_exceeded") return "異常攔截";
  if (v.scan === "ai_uploading") return "雲端辨識";
  if (v.scan === "done") return "完成";
  return "離線掃碼";
};

export const step = (action) => {
  switch (action) {
    case "ScanLeftQr":
      return "掃描左側QR";
    case "ScanRightQr":
      return "掃描右側QR";
    case "ApplyQrOffline":
      return "離線直接帶入";
    case "StartAiUpload":
      return "拍照或QR混合送AI";
    case "AiRejectAuth":
      return "Access驗證失敗";
    case "AiRejectQuota":
      return "達每日上限阻擋";
    case "AiSucceed":
      return "AI辨識成功並扣配額";
    case "AccessExpire":
      return "授權過期";
    case "ReLoginAccess":
      return "重新認證返回";
    case "ResetScan":
      return "重新掃描";
    case "Done":
      return null;
    default:
      return action;
  }
};
