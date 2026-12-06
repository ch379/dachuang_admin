import MergeInterventionComparison from "./MergeInterventionComparison";

export default function InterventionPanel({ range, selectedPlan, selectedDetourPlan, onSelectPlan }) {
  return (
    <section aria-labelledby="intervention-title">
      <div className="panel-head"><h2 id="intervention-title">干预建议</h2></div>
      {range.start && range.end ? (
        <div className="intervention-strategies">
          <MergeInterventionComparison range={range} selectedPlan={selectedPlan} selectedDetourPlan={selectedDetourPlan}
            onSelectPlan={onSelectPlan} />
        </div>
      ) : <div className="empty-card" role="status">选择时间段后查看干预建议</div>}
    </section>
  );
}
