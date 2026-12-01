export function buildInterventionTargets(flows, evaluations) {
  return flows.flatMap((flow) => {
    const evaluation = evaluations.find(({ siteName, direction }) =>
      siteName === flow.site_name && direction === flow.direction
    );
    const detourReady = evaluation?.result?.decision?.eligible_intervals > 0;
    if (flow.level !== "high" && !detourReady) return [];
    return [{
      id: `${flow.site_name}|${flow.direction}`,
      siteName: flow.site_name,
      direction: flow.direction,
      average: flow.average_count,
      threshold: flow.high_threshold,
      highFlow: flow.level === "high",
      evaluation,
    }];
  }).sort((first, second) =>
    Number(second.highFlow) - Number(first.highFlow)
    || (second.average - second.threshold) - (first.average - first.threshold)
  );
}

export function buildInterventionAdvice(target) {
  const { highFlow, average, siteName, direction } = target;
  return {
    signal: highFlow
      ? "核查该方向的排队长度、现行信号配时和相邻进口余量，再评估是否调整信号。"
      : "该时段平均车流低于高流量分级，先观察信号运行。",
    message: highFlow
      ? `所选历史时段内，${siteName}${direction}平均车流为 ${average.toFixed(1)} 辆/5分钟，达到该方向的高流量分级。相似时段出行请留意现场路况。`
      : null,
  };
}

export function buildRiskReasons(summary, predictionStats) {
  if (!summary) return [];
  const reasons = [];
  if (summary.avgVehicle >= 60) reasons.push("车流量持续处于高位");
  if (summary.avgSpeed <= 20) reasons.push("平均车速明显下降");
  if (predictionStats.peak >= 48) reasons.push(`预计 ${predictionStats.peakTime} 出现峰值压力`);
  if (!reasons.length) reasons.push("当前运行状态基本平稳");
  return reasons.slice(0, 3);
}
