import { useEffect, useState } from "react";
import { fetchKangtianDetour } from "./api/client";
import { toApiTime } from "./adminHelpers";

const candidates = [
  { route: "kangtian-eastbound", title: "星峰路西向东 → 康田路方向", key: "kangtian-xingfeng", siteName: "星峰路交叉口", direction: "西向东" },
  { route: "xingfeng-westbound", title: "康田路东向西 → 星峰路方向", key: "xingfeng-kangtian", siteName: "星峰路—康田路交叉口", direction: "东向西" },
];

export default function useDetourEvaluations(range) {
  const [loaded, setLoaded] = useState(null);
  useEffect(() => {
    if (!range.start || !range.end) return undefined;
    const controller = new AbortController();
    Promise.allSettled(candidates.map(async (candidate) => {
      const result = await fetchKangtianDetour({
        start: toApiTime(range.start),
        end: toApiTime(range.end),
        vehicles: 3,
        arrival_minutes: 0,
        route: candidate.route,
      }, controller.signal);
      return { ...candidate, result };
    })).then((responses) => {
      if (controller.signal.aborted) return;
      setLoaded({
        range,
        evaluations: candidates.map((candidate, index) =>
          responses[index].status === "fulfilled" ? responses[index].value : { ...candidate, result: null }
        ),
      });
    });
    return () => controller.abort();
  }, [range]);

  const evaluations = loaded?.range === range ? loaded.evaluations : [];
  return {
    evaluations,
    loading: Boolean(range.start && range.end && loaded?.range !== range),
  };
}
