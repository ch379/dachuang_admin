import kangtianRoutes from "./diversionRoutes.json";
import xingfengRoutes from "./xingfengDiversionRoutes.json";
import hengfuRoutes from "./hengfuDiversionRoutes.json";

export const DIVERSION_SITES = {
  kangtian: "康田路",
  xingfeng: "星峰路",
  hengfu: "恒福路",
};

export const DIVERSION_OPTIONS = {
  "kangtian-xingfeng": { simulation: "kangtian-eastbound", paths: kangtianRoutes },
  "xingfeng-kangtian": { simulation: "xingfeng-westbound", paths: xingfengRoutes },
  "kangtian-hengfu": {
    paths: hengfuRoutes["kangtian-hengfu"],
    roads: ["经星峰路、星光大道", "经康田路、星光大道掉头"],
  },
  "hengfu-kangtian": {
    paths: hengfuRoutes["hengfu-kangtian"],
    roads: ["经星光大道、星峰路，直达康田路", "经星光大道掉头、康田路"],
  },
  "xingfeng-hengfu": {
    paths: hengfuRoutes["xingfeng-hengfu"],
    roads: ["经星光大道", "经康田路、星光大道掉头"],
  },
  "hengfu-xingfeng": {
    paths: hengfuRoutes["hengfu-xingfeng"],
    roads: ["经星光大道，直达星峰路", "经星光大道掉头、康田路"],
  },
};

export function detourTripLabel(key) {
  if (!DIVERSION_OPTIONS[key]) return "";
  const [origin, destination] = key.split("-");
  return `${DIVERSION_SITES[origin]} → ${DIVERSION_SITES[destination]}`;
}
