export function buildInterventionPlan(target) {
  if (!target) return null;
  const regional = target.evaluation?.result?.regional_assessment;
  const eligible = target.evaluation?.result?.decision?.eligible_intervals || 0;
  if (regional?.recommendation === "trial" && eligible > 0) {
    return {
      key: "detour",
      title: `首选方案 · ${target.siteName} ${target.direction}`,
      action: "试行改道",
      reason: `已筛出 ${eligible} 个区间，源方向试算减少 ${target.evaluation.result.moved} 辆，沿线接收点均在各自参考线内。`,
      confidence: "有车流试算依据",
    };
  }
  if (target.highFlow) {
    return {
      key: "signal",
      title: `首选方案 · ${target.siteName} ${target.direction}`,
      action: "生成信号灯复核方案",
      reason: "当前方向达到高流量分级，但没有通过改道接收压力筛查，先核查配时、排队长度和相邻进口余量。",
      confidence: "需要现场信号数据确认",
    };
  }
  return {
    key: "observe",
    title: `首选方案 · ${target.siteName} ${target.direction}`,
    action: "继续观察",
    reason: "当前方向没有达到高流量分级，也没有通过改道筛查，暂不建议主动干预。",
    confidence: "当前时段压力有限",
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
