from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.service import require_dataset_version


SOURCE_SITE = "星峰路—康田路交叉口"
SOURCE_DIRECTION = "西向东"


def assess_signal_adjustment(db: Session, version: str, start: datetime, end: datetime) -> dict:
    if start.tzinfo is not None or end.tzinfo is not None or end <= start:
        raise ValueError("请选择有效的本地观测时段。")
    require_dataset_version(version)
    rows = db.execute(text(
        "SELECT stream_id, COUNT(vehicle_count) AS slots, SUM(vehicle_count) AS vehicles "
        "FROM traffic_stream_observation WHERE dataset_version = :version "
        "AND stream_id IN ('S23', 'S24') AND data_valid_flag = 1 "
        "AND timestamp >= :start AND timestamp < :end GROUP BY stream_id"
    ), {"version": version, "start": start.isoformat(sep=" "), "end": end.isoformat(sep=" ")}).mappings()
    observed = {row["stream_id"]: dict(row) for row in rows}
    streams = []
    for stream_id, name in (("S23", "左转单车道"), ("S24", "直行、右转合计")):
        row = observed.get(stream_id, {})
        streams.append({
            "stream_id": stream_id, "name": name,
            "slots": row.get("slots", 0), "vehicles": row.get("vehicles"),
        })

    return {
        "decision": "defer",
        "action": "调整西向东信号放行",
        "source_site": SOURCE_SITE,
        "source_direction": SOURCE_DIRECTION,
        "streams": streams,
        "evidence": [
            {"target": "康田路西向东", "known": "有左转单车道与直行、右转合计的实测车流。",
             "needed": "实际信号周期、对应相位、当前绿灯时长及调整时要压缩的相位。"},
            {"target": "星峰路交叉口", "known": "交付网图把康田路与星峰路接在同一主线上。",
             "needed": "核实西向东各转向接入星峰路的具体方向，以及路段长度和行程时间。"},
            {"target": "恒福路与合流区", "known": "有恒福路各方向、下穿主线车道组和北向南匝道的独立计数。",
             "needed": "核实从星峰路接入的方向、合流区检测点位置和可容纳的排队长度。"},
        ],
    }
