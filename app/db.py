from typing import Generator

from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import Session, declarative_base, sessionmaker

from app.config import get_settings


settings = get_settings()

engine = create_engine(settings.database_url, future=True, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)
Base = declarative_base()


def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def init_db() -> None:
    # Import models here to avoid circular imports.
    from app import models  # noqa: F401

    Base.metadata.create_all(bind=engine)
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_traffic_site_approach_timestamp "
                "ON traffic_data (site_name, approach, timestamp)"
            )
        )
        if inspect(conn).has_table("traffic_approach_observation"):
            conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_approach_version_name_direction_time "
                "ON traffic_approach_observation "
                "(dataset_version, site_name, direction, timestamp)"
            ))
            conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_approach_version_timestamp "
                "ON traffic_approach_observation (dataset_version, timestamp)"
            ))
