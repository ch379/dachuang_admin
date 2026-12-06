import logging
from datetime import datetime, timedelta
from typing import List, Literal, Optional

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from sqlalchemy.orm import Session

from app.cache import ttl_cache
from app.config import get_settings
from app.db import SessionLocal, get_db, init_db
from app.intervention_assessment import (
    MERGE_OBSERVATION_ROUTES,
    assess_signal_adjustment,
    get_historical_associations,
    get_merge_direction_flows,
    get_merge_observation_analysis,
    get_merge_observations,
)
from app.merge_intervention import (
    evaluate_network_interventions,
    merge_database_revision,
    merge_intervention_window,
    merge_observation_revision,
    warm_merge_intervention_caches,
)
from app.merge_scenario import DEFAULT_RECEIVER, simulate_kangtian_detour, simulate_merge
from app.traffic_propagation import simulate_traffic_propagation
from ml.versioned_inference import VERSION
from app.schemas import (
    AnalysisPoint,
    DataTimeRange,
    DirectionRoute,
    DirectionFlow,
    IntersectionPoint,
    PredictionBlendPoint,
    PredictionCompareSummary,
    PredictionMeta,
    PredictionOption,
    PredictionRecord,
    PublicConfig,
    TrafficRecord,
    UserAlert,
    UserAlertCreate,
    WeatherData,
)
from app.service import (
    create_user_alert,
    get_analysis_data,
    get_data_time_range,
    get_direction_routes,
    get_direction_flows,
    get_prediction_data,
    get_prediction_meta,
    get_prediction_compare,
    get_traffic_data,
    get_versioned_traffic_data,
    get_versioned_analysis_data,
    get_versioned_data_range,
    get_versioned_direction_flows,
    get_versioned_prediction_data,
    get_versioned_prediction_blend,
    get_versioned_prediction_compare,
    list_versioned_prediction_options,
    get_weather,
    list_user_alerts,
    list_prediction_options,
    list_dataset_versions,
    require_dataset_version,
    list_intersections,
)


settings = get_settings()
logger = logging.getLogger(__name__)
app = FastAPI(title=settings.app_name, version="0.1.0")

allow_origins = [item.strip() for item in settings.cors_allow_origins.split(",") if item.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=allow_origins if allow_origins else ["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "env": settings.app_env}


@app.on_event("startup")
def on_startup() -> None:
    init_db()
    try:
        with SessionLocal() as db:
            warm_merge_intervention_caches(db.get_bind(), VERSION)
    except Exception:
        logger.warning("Merge intervention cache warm-up failed", exc_info=True)


@app.get("/api/config/public", response_model=PublicConfig)
def get_public_config(dataset_version: str = Query(default="旧版"), db: Session = Depends(get_db)) -> PublicConfig:
    return PublicConfig(
        amap_api_key=settings.effective_amap_js_key,
        intersections=list_intersections(db, dataset_version),
    )


@app.get("/api/intersections", response_model=List[IntersectionPoint])
def intersections(dataset_version: str = Query(default="旧版"), db: Session = Depends(get_db)) -> List[IntersectionPoint]:
    return list_intersections(db, dataset_version)


@app.get("/api/dataset-versions")
def dataset_versions(db: Session = Depends(get_db)) -> list[dict]:
    return list_dataset_versions(db)


@app.get("/api/traffic", response_model=List[TrafficRecord])
def traffic(
    time_range: Optional[str] = Query(default=None, description="YYYY-MM-DD HH:MM[:SS]"),
    start_time: Optional[str] = Query(default=None, description="YYYY-MM-DD HH:MM[:SS]"),
    end_time: Optional[str] = Query(default=None, description="YYYY-MM-DD HH:MM[:SS]"),
    road_name: Optional[str] = Query(default=None),
    direction: Optional[str] = Query(default=None),
    dataset_version: str = Query(default="旧版"),
    limit: int = Query(default=500, ge=1, le=5000),
    db: Session = Depends(get_db),
) -> List[TrafficRecord]:
    try:
        if dataset_version != "旧版":
            return get_versioned_traffic_data(
                dataset_version, start_time, end_time, road_name, direction, limit
            )
        return get_traffic_data(
            db=db,
            time_range=time_range,
            start_time=start_time,
            end_time=end_time,
            road_name=road_name,
            direction=direction,
            limit=limit,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/prediction", response_model=List[PredictionRecord])
def prediction(
    time_range: Optional[str] = Query(default=None, description="YYYY-MM-DD HH:MM[:SS]"),
    road_name: Optional[str] = Query(default=None),
    direction: Optional[str] = Query(default=None),
    dataset_version: str = Query(default="旧版"),
    db: Session = Depends(get_db),
) -> List[PredictionRecord]:
    try:
        if dataset_version != "旧版":
            return get_versioned_prediction_data(dataset_version, time_range, road_name, direction)
        return get_prediction_data(db=db, time_range=time_range, road_name=road_name, direction=direction)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/prediction/meta", response_model=PredictionMeta)
def prediction_meta(dataset_version: str = Query(default="旧版")) -> PredictionMeta:
    if dataset_version == "旧版":
        return PredictionMeta(**get_prediction_meta())

    from ml.versioned_inference import get_version_model_meta

    try:
        require_dataset_version(dataset_version)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return PredictionMeta(**get_version_model_meta(dataset_version))


@app.get("/api/prediction/options", response_model=List[PredictionOption])
def prediction_options(dataset_version: str = Query(default="旧版"), db: Session = Depends(get_db)) -> List[PredictionOption]:
    if dataset_version == "旧版":
        return list_prediction_options(db)
    try:
        return list_versioned_prediction_options(dataset_version)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/prediction/compare", response_model=PredictionCompareSummary)
def prediction_compare(
    time_range: str = Query(description="YYYY-MM-DD HH:MM[:SS]"),
    road_name: str = Query(),
    direction: str = Query(),
    dataset_version: str = Query(default="旧版"),
    db: Session = Depends(get_db),
) -> PredictionCompareSummary:
    try:
        if dataset_version != "旧版":
            return get_versioned_prediction_compare(dataset_version, time_range, road_name, direction)
        return get_prediction_compare(db=db, time_range=time_range, road_name=road_name, direction=direction)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/prediction/blend", response_model=list[PredictionBlendPoint])
def prediction_blend(time_range: str, road_name: str, direction: str, dataset_version: str = VERSION) -> list[PredictionBlendPoint]:
    try:
        return get_versioned_prediction_blend(dataset_version, time_range, road_name, direction)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/weather", response_model=WeatherData)
def weather(
    time_range: Optional[str] = Query(default=None, description="YYYY-MM-DD HH:MM[:SS]"),
    db: Session = Depends(get_db),
) -> WeatherData:
    try:
        return get_weather(db=db, time_range=time_range)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/analysis", response_model=List[AnalysisPoint])
def analysis(
    start_time: str = Query(description="YYYY-MM-DD HH:MM[:SS]"),
    end_time: str = Query(description="YYYY-MM-DD HH:MM[:SS]"),
    interval_minutes: int = Query(default=10),
    road_name: Optional[str] = Query(default=None),
    direction: Optional[str] = Query(default=None),
    dataset_version: str = Query(default="旧版"),
    db: Session = Depends(get_db),
) -> List[AnalysisPoint]:
    try:
        if dataset_version != "旧版":
            return get_versioned_analysis_data(
                dataset_version, start_time, end_time, interval_minutes, road_name, direction
            )
        return get_analysis_data(
            db=db,
            start_time=start_time,
            end_time=end_time,
            interval_minutes=interval_minutes,
            road_name=road_name,
            direction=direction,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/data-range", response_model=DataTimeRange)
def data_range(dataset_version: str = Query(default="旧版"), db: Session = Depends(get_db)) -> DataTimeRange:
    try:
        if dataset_version != "旧版":
            return get_versioned_data_range(dataset_version)
        return get_data_time_range(db)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.get("/api/direction-routes", response_model=List[DirectionRoute], response_model_exclude_none=True)
def direction_routes(dataset_version: str = Query(default="旧版"), include_merge: bool = False) -> List[DirectionRoute]:
    routes = get_direction_routes(dataset_version)
    return [*routes, *MERGE_OBSERVATION_ROUTES] if include_merge and dataset_version == VERSION else routes


@app.get("/api/direction-flows", response_model=List[DirectionFlow])
def direction_flows(
    start_time: str, end_time: str, dataset_version: str = Query(default="旧版"),
    include_merge: bool = False, db: Session = Depends(get_db),
) -> List[DirectionFlow]:
    try:
        if dataset_version != "旧版":
            flows = get_versioned_direction_flows(dataset_version, start_time, end_time)
            if include_merge and dataset_version == VERSION:
                return [*flows, *get_merge_direction_flows(start_time, end_time)]
            return flows
        return get_direction_flows(db, start_time, end_time)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/intervention-assessment/associations")
def historical_traffic_associations(db: Session = Depends(get_db)) -> dict:
    try:
        return get_historical_associations(db, VERSION)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/intervention-assessment")
def intervention_assessment(
    start: datetime, end: datetime, target: str = Query(default="stream:S01"),
    source: str | None = None,
    db: Session = Depends(get_db),
) -> dict:
    try:
        return assess_signal_adjustment(db, VERSION, start, end, target, source)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/kangtian-detour")
def kangtian_detour(
    start: datetime, end: datetime, vehicles: int = Query(default=3, ge=0),
    arrival_minutes: int = Query(default=0), route: str = Query(default="kangtian-eastbound"),
    db: Session = Depends(get_db),
) -> dict:
    if arrival_minutes not in (0, 5):
        raise HTTPException(status_code=400, detail="请选择在同一或下一个 5 分钟区间到达。")
    try:
        return simulate_kangtian_detour(db, VERSION, start, end, vehicles, arrival_minutes, route)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/merge-observations")
def merge_observations(start: datetime, end: datetime) -> list[dict]:
    try:
        return get_merge_observations(start, end)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="本地缺少合流区下游观测文件。") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/merge-observations/analysis")
def merge_observation_analysis(point: Literal["mainline", "ramp"], start: datetime, end: datetime,
                               interval_minutes: int = 10) -> dict:
    try:
        return get_merge_observation_analysis(point, start, end, interval_minutes)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="本地缺少合流区下游观测文件。") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@ttl_cache(seconds=180, maxsize=8)
def _merge_interventions_body(bind, version, start, end, database_revision, observation_revision):
    with Session(bind=bind) as db:
        result = evaluate_network_interventions(db, version, start, end)
    return JSONResponse(result).body


@app.get("/api/merge-interventions")
def merge_interventions(start: datetime, end: datetime, db: Session = Depends(get_db)) -> dict:
    try:
        first, last = merge_intervention_window(start, end)
        bind = db.get_bind()
        database_revision = merge_database_revision(bind)
        # The full chart series can be large for long ranges.
        if database_revision is None or last - first > timedelta(days=7):
            return JSONResponse(evaluate_network_interventions(db, VERSION, first, last))
        content = _merge_interventions_body(bind, VERSION, first, last, database_revision, merge_observation_revision())
        return Response(content=content, media_type="application/json")
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="本地缺少合流区下游观测文件。") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/traffic-propagation")
def traffic_propagation(start: datetime, end: datetime, db: Session = Depends(get_db)) -> dict:
    try:
        return simulate_traffic_propagation(db, VERSION, start, end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/merge-scenario")
def merge_scenario(
    start: datetime = Query(default=datetime(2025, 10, 20, 8)),
    receiver_site: str = Query(default=DEFAULT_RECEIVER[0]),
    receiver_direction: str = Query(default=DEFAULT_RECEIVER[1]),
    diversion_percent: float = Query(default=10, ge=0, le=100),
    ramp_share_percent: float = Query(default=50, ge=0, le=100),
    lag_minutes: int = Query(default=5, ge=0, le=30, multiple_of=5),
    db: Session = Depends(get_db),
) -> dict:
    try:
        return simulate_merge(
            db, VERSION, start, (receiver_site, receiver_direction),
            diversion_percent, ramp_share_percent, lag_minutes,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="本地缺少合流区下游观测文件。") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/user-alerts", response_model=UserAlert)
def post_user_alert(payload: UserAlertCreate) -> UserAlert:
    return create_user_alert(payload)


@app.get("/api/user-alerts", response_model=List[UserAlert])
def get_user_alerts(after_id: int = Query(default=0, ge=0)) -> List[UserAlert]:
    return list_user_alerts(after_id=after_id)
