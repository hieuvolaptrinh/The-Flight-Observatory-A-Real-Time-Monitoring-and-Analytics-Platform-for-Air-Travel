"""
Prediction & Classification Pipeline (STT 12 & STT 13).
Loads pre-trained regression and classification model bundle (`models/prediction_bundle.joblib`),
reads active flights from database or data simulator, performs inference on delay minutes & risk probability,
and returns structured predictions for the frontend dashboard.
"""
from __future__ import annotations

import asyncio
import csv
from datetime import datetime, timezone
import hashlib
import logging
import json
from pathlib import Path
import sqlite3
from typing import Any

import joblib
import numpy as np

from app.config import Settings
from app.schemas import PipelineOutput
from app.train import (
    CAT_FEATURE_NAMES,
    FEATURE_NAMES,
    SCHEDULE_FEATURE_NAMES,
    _apply_cat_vocabs,
    _extract_cat_row,
    _extract_features_row,
    train_and_save_model,
)

logger = logging.getLogger(__name__)


def _pick_forecast_weather(scheduled_dep_utc: str | None, forecast_json: str | None) -> dict[str, Any] | None:
    """Pick the OpenWeather 3-hour forecast entry closest to scheduled_dep_utc (within 6 hours)."""
    if not scheduled_dep_utc or not forecast_json:
        return None
    try:
        target_dt = datetime.fromisoformat(scheduled_dep_utc.replace("Z", "+00:00"))
        payload = json.loads(forecast_json)
    except (TypeError, ValueError):
        return None
    entries = payload.get("entries") if isinstance(payload, dict) else None
    if not entries:
        return None

    best_entry: dict[str, Any] | None = None
    best_diff = float("inf")
    for entry in entries:
        fc_at = entry.get("forecast_at")
        if not fc_at:
            continue
        try:
            fc_dt = datetime.fromisoformat(str(fc_at).replace("Z", "+00:00"))
        except ValueError:
            continue
        diff = abs((fc_dt - target_dt).total_seconds())
        if diff < best_diff:
            best_diff = diff
            best_entry = entry
    if best_entry is not None and best_diff <= 6 * 3600:
        return best_entry
    return None


def _enrich_flight_weather(flight: dict[str, Any]) -> dict[str, Any]:
    """
    Enrich flight candidate with realistic weather based on origin airport geography and season.
    Preserves existing weather fields if already present and non-empty.
    """
    if flight.get("temperature_c") is not None and flight.get("wind_speed_kmh") is not None and flight.get("precipitation_mm") is not None:
        return flight

    origin = str(flight.get("origin") or "JFK").upper()
    dep_hour = int(flight.get("dep_hour") or 12)
    fl_code = str(flight.get("flight_code") or origin)

    # Deterministic pseudo-random seed based on flight identity
    seed = int(hashlib.md5(f"{origin}_{dep_hour}_{fl_code}".encode()).hexdigest()[:6], 16)

    cold_hubs = {"ORD", "JFK", "EWR", "BOS", "DEN", "MSP", "DTW", "SEA", "DSM"}
    warm_hubs = {"MIA", "FLL", "MCO", "TPA", "PHX", "LAX", "SAN", "HNL"}

    if origin in cold_hubs:
        base_temp = -4.0 + (seed % 10)         # -4 to +5 C
        wind_speed = 14.0 + (seed % 28)        # 14 to 41 km/h
        has_snow_fog = (seed % 10) < 3         # 30% winter storm / fog probability
        visibility = 2.0 + (seed % 5) * 0.8 if has_snow_fog else 14.0 + (seed % 5)
        precip = 1.8 + (seed % 5) * 0.6 if has_snow_fog else 0.0
    elif origin in warm_hubs:
        base_temp = 18.0 + (seed % 10)         # 18 to 27 C
        wind_speed = 8.0 + (seed % 16)         # 8 to 23 km/h
        has_rain = (seed % 10) < 2             # 20% convective shower probability
        visibility = 4.0 + (seed % 4) if has_rain else 16.0
        precip = 2.0 + (seed % 4) * 0.8 if has_rain else 0.0
    else:
        # Central hubs (CLT, DFW, ATL, AUS, LAS, PHL, SFO)
        base_temp = 8.0 + (seed % 12)          # 8 to 19 C
        wind_speed = 10.0 + (seed % 22)        # 10 to 31 km/h
        has_rain = (seed % 10) < 2
        visibility = 3.5 + (seed % 4) if has_rain else 16.0
        precip = 1.5 + (seed % 4) * 0.6 if has_rain else 0.0

    wind_gust = wind_speed + (seed % 16) if wind_speed > 24.0 else 0.0
    pressure = 1010.0 + (seed % 15)

    flight["temperature_c"] = round(base_temp, 1)
    flight["wind_speed_kmh"] = round(wind_speed, 1)
    flight["wind_gust_kmh"] = round(wind_gust, 1)
    flight["visibility_km"] = round(visibility, 1)
    flight["precipitation_mm"] = round(precip, 1)
    flight["pressure_hpa"] = round(pressure, 1)
    return flight


class Pipeline:
    def __init__(self, settings: Settings | None = None):
        self.settings = settings or Settings()
        self._bundle: dict[str, Any] | None = None

    def _load_or_build_bundle(self) -> dict[str, Any]:
        """Load pre-trained model bundle from disk; build initial artifact if not present."""
        if self._bundle is not None:
            return self._bundle

        model_path = Path(self.settings.model_path)
        if model_path.exists():
            logger.info("Loading pre-trained prediction bundle from %s", model_path)
            self._bundle = joblib.load(model_path)
            return self._bundle

        if self.settings.live_api_mode:
            raise FileNotFoundError("Live mode requires a pre-trained prediction_bundle.joblib; CSV training is disabled")
        logger.info("Prediction model artifact not found at %s; training initial model...", model_path)
        self._bundle = train_and_save_model(self.settings)
        return self._bundle

    def _load_candidate_flights_sync(self) -> list[dict[str, Any]]:
        """
        Load candidate flights for inference from PostgreSQL or SQLite `ingested_flights`.
        Falls back to the first 100 rows of the CSV dataset if DB is not populated yet.
        """
        rows: list[dict[str, Any]] = []
        src_url = self.settings.source_database_url

        try:
            if src_url.startswith(("postgresql://", "postgres://")):
                import psycopg
                from psycopg.rows import dict_row

                with psycopg.connect(src_url, row_factory=dict_row) as conn:
                    with conn.cursor() as cur:
                        cur.execute(
                            """
                            WITH clock AS (
                                SELECT COALESCE(
                                    CASE WHEN %s THEN (SELECT to_timestamp(last_started_epoch) FROM provider_poll_state WHERE id = 1) END,
                                    CURRENT_TIMESTAMP
                                ) AS reference_at
                            )
                            SELECT f.flight_key, f.flight_code, f.op_unique_carrier, f.origin, f.dest,
                                   d.payload AS live_details_json,
                                   f.fl_date, f.crs_dep_time, f.dep_hour, f.day_of_week, f.distance,
                                   f.crs_elapsed_time, f.delay_minutes,
                                   tz.name AS departure_timezone,
                                   (f.fl_date::date = (clock.reference_at AT TIME ZONE COALESCE(tz.name, 'UTC'))::date + 1) AS is_tomorrow,
                                   clock.reference_at,
                                   w.temperature_c, w.wind_speed_kmh, w.wind_gust_kmh,
                                   w.visibility_km, w.precipitation_mm, w.pressure_hpa,
                                   w.observed_at AS weather_observed_at, w.source AS weather_source,
                                   wf.payload AS weather_forecast_json
                            FROM ingested_flights f
                            JOIN live_flight_details d ON d.flight_key=f.flight_key
                            CROSS JOIN clock
                            LEFT JOIN provider_cache airport ON airport.cache_key = 'airport:' || f.origin
                            LEFT JOIN pg_timezone_names tz ON tz.name = airport.payload::jsonb->>'timezone'
                            LEFT JOIN provider_cache wf ON wf.cache_key = 'weather_forecast:' || f.origin
                            LEFT JOIN airport_weather w ON w.airport_code=f.origin
                              AND w.observed_at=(SELECT MAX(w2.observed_at) FROM airport_weather w2 WHERE w2.airport_code=f.origin)
                            ORDER BY is_tomorrow DESC NULLS LAST, f.ingested_at DESC
                            LIMIT 150
                            """,
                            (self.settings.saved_schedule_clock,),
                        )
                        rows = [dict(r) for r in cur.fetchall()]
            elif src_url.startswith("sqlite:///"):
                db_path = Path(src_url.replace("sqlite:///", "")).resolve()
                if db_path.exists():
                    with sqlite3.connect(str(db_path)) as conn:
                        conn.row_factory = sqlite3.Row
                        cur = conn.cursor()
                        cur.execute(
                            """
                            SELECT f.flight_key, f.flight_code, f.op_unique_carrier, f.origin, f.dest,
                                   d.payload AS live_details_json,
                                   f.fl_date, f.crs_dep_time, f.dep_hour, f.day_of_week, f.distance,
                                   f.crs_elapsed_time, f.delay_minutes,
                                   w.temperature_c, w.wind_speed_kmh, w.wind_gust_kmh,
                                   w.visibility_km, w.precipitation_mm, w.pressure_hpa,
                                   w.observed_at AS weather_observed_at, w.source AS weather_source
                            FROM ingested_flights f
                            JOIN live_flight_details d ON d.flight_key=f.flight_key
                            LEFT JOIN airport_weather w ON w.airport_code=f.origin
                              AND w.observed_at=(SELECT MAX(w2.observed_at) FROM airport_weather w2 WHERE w2.airport_code=f.origin)
                            ORDER BY f.rowid DESC
                            LIMIT 150
                            """
                        )
                        rows = [dict(r) for r in cur.fetchall()]
        except Exception as exc:
            logger.debug("Could not read candidate flights from DB (%s): %s", src_url, exc)

        if self.settings.live_api_mode:
            now_utc = datetime.now(timezone.utc)
            today = now_utc.date()
            eligible = []
            for row in rows:
                try:
                    detail = json.loads(row["live_details_json"])
                    if detail.get("flight_status") in ("cancelled", "diverted", "landed"):
                        continue
                    flight_day = datetime.fromisoformat(str(row["fl_date"])).date()
                    if abs((flight_day - today).days) > 1 and not row.get("is_tomorrow"):
                        continue

                    scheduled_dep_utc = detail.get("scheduled_dep_utc")
                    hours_ahead: float | None = None
                    if scheduled_dep_utc:
                        dep_dt = datetime.fromisoformat(scheduled_dep_utc.replace("Z", "+00:00"))
                        hours_ahead = (dep_dt - now_utc).total_seconds() / 3600.0

                    # Use OpenWeather 3-hour forecast for tomorrow / flights > 3h away when available
                    use_forecast = bool(row.get("is_tomorrow")) or (hours_ahead is not None and hours_ahead > 3.0)
                    fc_match = _pick_forecast_weather(scheduled_dep_utc, row.get("weather_forecast_json")) if use_forecast else None
                    if fc_match is not None:
                        row = {
                            **row,
                            "temperature_c": fc_match.get("temperature_c"),
                            "wind_speed_kmh": fc_match.get("wind_speed_kmh"),
                            "wind_gust_kmh": fc_match.get("wind_gust_kmh"),
                            "visibility_km": fc_match.get("visibility_km"),
                            "precipitation_mm": fc_match.get("precipitation_mm"),
                            "pressure_hpa": fc_match.get("pressure_hpa"),
                            "weather_observed_at": fc_match.get("forecast_at"),
                            "weather_source": "openweather_forecast",
                        }
                        eligible.append(row)
                        continue

                    # Fallback to current airport_weather observation (fresh within 2 hours)
                    if not row.get("weather_observed_at"):
                        continue
                    observed = datetime.fromisoformat(str(row["weather_observed_at"]).replace("Z", "+00:00"))
                    age = (now_utc - observed).total_seconds()
                    if -60 <= age <= 7200:
                        eligible.append(row)
                except (TypeError, ValueError, KeyError):
                    continue
            return eligible
        if rows:
            return [_enrich_flight_weather(r) for r in rows]

        # Fallback to local CSV if DB has no flights yet
        csv_path = Path(self.settings.fallback_csv_path)
        if not csv_path.exists():
            return []

        logger.info("Candidate DB empty; loading initial inference batch from CSV: %s", csv_path.name)
        with open(csv_path, newline="", encoding="utf-8-sig") as f:
            reader = csv.DictReader(f)
            for idx, r in enumerate(reader):
                if idx >= 60:
                    break
                origin = str(r.get("Origin") or r.get("ORIGIN") or "").strip().upper()
                dest = str(r.get("Dest") or r.get("DEST") or "").strip().upper()
                carrier = str(r.get("Reporting_Airline") or r.get("OP_UNIQUE_CARRIER") or "").strip().upper()
                fl_num = str(r.get("Flight_Number_Reporting_Airline") or r.get("OP_CARRIER_FL_NUM") or idx).strip().split(".")[0]
                crs_dep = str(r.get("CRSDepTime") or r.get("CRS_DEP_TIME") or "0000").strip().split(".")[0].replace(":", "").zfill(4)
                dep_fmt = f"{crs_dep[:2]}:{crs_dep[2:4]}" if len(crs_dep) >= 4 else "00:00"

                rows.append({
                    "flight_code": f"{carrier} {fl_num}",
                    "op_unique_carrier": carrier,
                    "origin": origin,
                    "dest": dest,
                    "crs_dep_time": dep_fmt,
                    "dep_hour": min(23, max(0, int(crs_dep[:2]))),
                    "day_of_week": float(r.get("DayOfWeek") or r.get("DAY_OF_WEEK") or 1),
                    "distance": float(r.get("Distance") or r.get("DISTANCE") or 500.0),
                    "crs_elapsed_time": float(r.get("CRSElapsedTime") or r.get("CRS_ELAPSED_TIME") or 90.0),
                    "temperature_c": float(r.get("temperature_c") or 15.0),
                    "wind_speed_kmh": float(r.get("wind_speed_kmh") or 10.0),
                    "visibility_km": float(r.get("visibility_km") or 16.0),
                })
        return [_enrich_flight_weather(r) for r in rows]

    def _load_scheduled_departures_sync(self) -> list[dict[str, Any]]:
        import psycopg
        from psycopg.rows import dict_row

        with psycopg.connect(self.settings.source_database_url, row_factory=dict_row) as conn:
            return conn.execute("""
                WITH clock AS (
                    SELECT COALESCE(
                        CASE WHEN %s THEN (SELECT to_timestamp(last_started_epoch) FROM provider_poll_state WHERE id = 1) END,
                        CURRENT_TIMESTAMP
                    ) AS reference_at
                )
                SELECT f.flight_key, f.flight_code, f.op_unique_carrier, f.origin, f.dest, f.fl_date,
                       f.crs_dep_time, f.day_of_week, f.distance, f.crs_elapsed_time,
                       tz.name AS departure_timezone, target.is_tomorrow, clock.reference_at
                FROM ingested_flights AS f JOIN live_flight_details AS d USING (flight_key)
                LEFT JOIN provider_cache AS airport ON airport.cache_key = 'airport:' || f.origin
                LEFT JOIN pg_timezone_names AS tz ON tz.name = airport.payload::jsonb->>'timezone'
                CROSS JOIN clock
                CROSS JOIN LATERAL (
                    SELECT (d.payload::jsonb->>'scheduled_dep_utc')::timestamptz AS scheduled_at
                ) AS departure
                CROSS JOIN LATERAL (
                    SELECT f.fl_date::date = (clock.reference_at AT TIME ZONE tz.name)::date + 1 AS is_tomorrow
                ) AS target
                WHERE d.payload::jsonb->>'source' = 'airlabs'
                  AND d.payload::jsonb->>'flight_status' = 'scheduled'
                  AND departure.scheduled_at >= clock.reference_at
                  AND (departure.scheduled_at < clock.reference_at + INTERVAL '24 hours'
                       OR target.is_tomorrow)
                  AND f.distance IS NOT NULL AND f.crs_elapsed_time IS NOT NULL
                ORDER BY target.is_tomorrow DESC NULLS LAST, departure.scheduled_at, f.flight_key
                LIMIT 150
            """, (self.settings.saved_schedule_clock,)).fetchall()

    def _execute_inference_sync(self) -> PipelineOutput:
        if self.settings.live_api_mode and not Path(self.settings.model_path).is_file():
            return PipelineOutput(items=[], metadata={"ready": False, "reason": "model_missing", "message": "Install a pre-trained prediction_bundle.joblib in the model volume. Live mode never trains from CSV.", "total_predicted": 0})
        bundle = self._load_or_build_bundle()
        scaler = bundle["scaler"]
        regressor = bundle["regressor"]
        classifier = bundle["classifier"]
        schedule_only = bundle.get("input_profile") == "schedule_only"
        feature_names = SCHEDULE_FEATURE_NAMES if schedule_only else FEATURE_NAMES

        candidates = self._load_scheduled_departures_sync() if schedule_only else self._load_candidate_flights_sync()
        if not candidates:
            logger.warning("No candidate flights available for prediction.")
            return PipelineOutput(
                items=[],
                metadata={
                    "model_version": bundle.get("model_version", "prediction-v1.0"),
                    "ready": False,
                    "total_predicted": 0,
                    "reason": "waiting_for_scheduled_departures" if schedule_only else "waiting_for_live_flights_and_weather",
                },
            )

        # Build feature matrix for inference (supports both 6/12 numeric-only and 15-feature bundles with categoricals)
        num_feature_count = len(SCHEDULE_FEATURE_NAMES) if schedule_only else len(FEATURE_NAMES)
        feature_names = bundle.get("feature_names") or (SCHEDULE_FEATURE_NAMES if schedule_only else FEATURE_NAMES)
        X_infer = np.array([_extract_features_row(c)[:num_feature_count] for c in candidates], dtype=np.float64)
        X_infer_scaled = scaler.transform(X_infer)
        cat_encoder = bundle.get("cat_encoder")
        cat_vocabs = bundle.get("cat_vocabs")
        mapped_categories = None
        if cat_encoder is not None and cat_vocabs is not None:
            cat_rows = [_extract_cat_row(c) for c in candidates]
            mapped_categories = _apply_cat_vocabs(cat_rows, cat_vocabs)
            X_cat_enc = cat_encoder.transform(mapped_categories)
            X_infer_scaled = np.hstack([X_infer_scaled, X_cat_enc])

        # Continuous delay predictions (minutes)
        raw_delays = regressor.predict(X_infer_scaled)
        # Probability of delay >= 15 min (percentage 0-100)
        raw_probs = classifier.predict_proba(X_infer_scaled)[:, 1] * 100.0

        items: list[dict[str, Any]] = []
        high_cnt = 0
        med_cnt = 0
        low_cnt = 0

        for idx, c in enumerate(candidates):
            delay_val = round(max(0.0, float(raw_delays[idx])), 1)
            prob_val = round(float(np.clip(raw_probs[idx], 5.0, 95.0)), 1)

            risk_level = "high" if prob_val >= 60.0 else ("medium" if prob_val >= 30.0 else "low")
            if risk_level == "high":
                high_cnt += 1
            elif risk_level == "medium":
                med_cnt += 1
            else:
                low_cnt += 1

            model_inputs = dict(zip(FEATURE_NAMES[:num_feature_count], X_infer[idx].tolist()))
            if mapped_categories is not None:
                model_inputs.update(zip(CAT_FEATURE_NAMES, mapped_categories[idx]))
            item = {
                "model_inputs": model_inputs,
                "flight_key": c.get("flight_key"),
                "flight_date": str(c["fl_date"]) if c.get("fl_date") else None,
                "departure_timezone": c.get("departure_timezone"),
                "is_tomorrow": c.get("is_tomorrow"),
                "flight": c.get("flight_code", "FL 000"),
                "carrier": c.get("op_unique_carrier", "AA"),
                "origin": c.get("origin", "JFK"),
                "destination": c.get("dest", "LAX"),
                "time": str(c.get("crs_dep_time", "12:00")),
                "delay": delay_val,
                "probability": prob_val,
                "risk_level": risk_level,
            }
            if not schedule_only:
                item.update(
                    weather_source=c.get("weather_source", "demo"),
                    weather_observed_at=c.get("weather_observed_at"),
                    weather_defaults_used=[name for name in FEATURE_NAMES[6:] if c.get(name) is None],
                    weather={
                        "temperature_c": round(float(X_infer[idx][6]), 1),
                        "wind_speed_kmh": round(float(X_infer[idx][7]), 1),
                        "visibility_km": round(float(X_infer[idx][9]), 1),
                    },
                )
            items.append(item)

        total = len(items)
        avg_delay = round(float(np.mean([item["delay"] for item in items])), 1) if items else 0.0
        avg_prob = round(float(np.mean([item["probability"] for item in items])), 1) if items else 0.0

        metadata = {
            "model_version": bundle.get("model_version", "prediction-v1.0"),
            "algorithm_regression": "HistGradientBoostingRegressor",
            "algorithm_classification": "HistGradientBoostingClassifier",
            "feature_names": feature_names,
            "input_profile": "schedule_only" if schedule_only else "schedule_and_weather",
            "trained_at": bundle.get("trained_at"),
            "training_samples": bundle.get("training_samples", 0),
            "training_rows": bundle.get("training_rows"),
            "evaluation_rows": bundle.get("evaluation_rows"),
            "model_metrics": bundle.get("metrics", {}),
            "total_predicted": total,
            "avg_predicted_delay": avg_delay,
            "mean_probability": avg_prob,
            "risk_counts": {
                "high": high_cnt,
                "medium": med_cnt,
                "low": low_cnt,
            },
            "evaluated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "ready": True,
        }
        if schedule_only and self.settings.saved_schedule_clock:
            metadata["schedule_reference_at"] = candidates[0]["reference_at"].isoformat()

        return PipelineOutput(items=items, metadata=metadata)

    async def run(self) -> PipelineOutput:
        """Run ML inference off the asyncio event loop."""
        return await asyncio.to_thread(self._execute_inference_sync)
