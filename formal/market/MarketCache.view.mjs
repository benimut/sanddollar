export const title = "Sand Dollar 市場行情快取狀態機 MarketCache";

export const colors = {
  活躍追蹤: "teal",
  停用與淘汰: "orange",
  回補完成: "blue",
  回補失敗: "purple",
};

export const state = (v) => {
  if (v.manualOnly) return "手動暫停-不自動復活";
  if (v.evictedByLru) return "LRU軟淘汰-查詢可復活";
  if (v.backfill === "done") return v.pinned ? "固定追蹤-回補完成" : "活躍追蹤-回補完成";
  if (v.backfill === "failed") return "活躍追蹤-回補失敗3次";
  return v.pinned ? "固定追蹤-待回補" : "活躍追蹤-待回補";
};

export const group = (v) => {
  if (v.manualOnly || v.evictedByLru) return "停用與淘汰";
  if (v.backfill === "done") return "回補完成";
  if (v.backfill === "failed") return "回補失敗";
  return "活躍追蹤";
};

export const step = (action) => {
  switch (action) {
    case "LruEvict":
      return "達500上限LRU軟淘汰";
    case "QueryRevive":
      return "再次查詢自動復活";
    case "ManualPause":
      return "切換手動暫停";
    case "BackfillSuccess":
      return "歷史回補成功";
    case "BackfillFailRetry":
      return "回補失敗重試";
    case "BackfillFailMax":
      return "連敗3次轉失敗";
    case "Done":
      return null;
    default:
      return action;
  }
};
