export const title = "Sand Dollar 投資帳務引擎 LedgerEngine";

export const colors = {
  正常帳務: "teal",
  防呆攔截: "orange",
  負現金警示: "yellow",
};

export const state = (v) => {
  if (v.phase === "blocked") return "超賣阻擋-OVERSOLD_LOT";
  if (v.cash < 0) return "負現金持倉-僅警示未阻擋";
  if (v.lots === 0 && v.fxBal === 0) return "空倉-僅台幣現金";
  if (v.lots === 0 && v.fxBal > 0) return "空倉-含外幣均匯池";
  if (v.splitDone) return "持倉中-已套用分割";
  return "持倉中-批次追蹤";
};

export const group = (v) => {
  if (v.phase === "blocked") return "防呆攔截";
  if (v.cash < 0) return "負現金警示";
  return "正常帳務";
};

export const step = (action, from, to) => {
  switch (action) {
    case "DepositTwd":
      return from.cash < 0 && to.cash >= 0 ? "補入金解除負現金" : "入金台幣";
    case "ExchangeTwdToUsd":
      return "台幣換匯建立均匯";
    case "BuyStock":
      return to.cash < 0 ? "買入-現金不足轉負" : "買入建立批次";
    case "StockSplit":
      return "套用股票分割";
    case "SellStock":
      return to.lots === 0 ? "賣出清倉沖銷" : "部分賣出沖銷";
    case "RejectOversell":
      return "無庫存賣出遭阻擋";
    case "RecoverFromBlock":
      return "修正賣出數量";
    case "Done":
      return null;
    default:
      return action;
  }
};
