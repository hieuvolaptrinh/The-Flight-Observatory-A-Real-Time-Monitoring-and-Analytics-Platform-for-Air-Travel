import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import sqlite3
from threading import Event

import httpx
from pydantic import SecretStr
import pytest

from app.config import Settings
from app.db import FlightRepository, SCHEMA_SQL
from app.live_store import LiveStore, quota_period
from app.pipeline import Pipeline, normalize_record
from app.providers import LiveProviders, normalize_schedule, normalize_weather, accounts_from_settings
from app.schedule import Flight, outcome_params


AIRPORTS = {
    "JFK": {"iata_code": "JFK", "lat": 40.64, "lng": -73.78, "timezone": "America/New_York"},
    "LAX": {"iata_code": "LAX", "lat": 33.94, "lng": -118.41, "timezone": "America/Los_Angeles"},
}
SCHEDULE = {"airline_iata": "AA", "flight_number": "123", "dep_iata": "JFK", "arr_iata": "LAX",
    "dep_time": "2026-11-17 10:00", "arr_time": "2026-11-17 13:00", "status": "scheduled"}
WEATHER = {"dt": 1794927600, "main": {"temp": 0, "pressure": 1012}, "wind": {"speed": 10}, "visibility": 8000}


@pytest.fixture
def repo(tmp_path):
    return FlightRepository("sqlite:///" + str(tmp_path / "flights.db"))


def settings(repo, **kwargs):
    return Settings(database_url=repo.database_url, airlabs_api_key="test-key", openweather_api_key="weather-key", airlabs_accounts="", **kwargs)


def normalize(raw):
    return normalize_schedule(raw, AIRPORTS["JFK"], AIRPORTS["LAX"], "2026-11-17T15:00:00+00:00")


def test_timezones_unknown_and_zero_delay():
    record = normalize(SCHEDULE)
    assert record["CRS_ELAPSED_TIME"] == 360
    assert 2400 < record["DISTANCE"] < 2600
    assert record["DELAY_MINUTES"] is None
    normalized = normalize_record(record, "now", "now")
    assert normalized["delay_status"] == "unknown"
    assert normalized["is_delayed"] is None
    assert normalize({**SCHEDULE, "dep_delayed": 0})["DELAY_MINUTES"] == 0


def test_actual_departure_arrival_are_separate_and_estimates_not_outcomes():
    record = normalize({**SCHEDULE, "dep_actual": "2026-11-17 10:10", "arr_actual": "2026-11-17 12:55"})
    assert record["_details"]["dep_delay_min"] == 10
    assert record["_details"]["arr_delay_min"] == -5
    assert record["DELAY_MINUTES"] == -5
    estimate = normalize({**SCHEDULE, "arr_delayed": 20})
    assert estimate["_details"]["delay_kind"] == "estimated"
    assert estimate["_details"]["arr_delay_min"] is None
    assert normalize({**SCHEDULE, "status": "cancelled", "arr_delayed": 20})["DELAY_MINUTES"] is None


def test_weather_units_and_optional_gust():
    weather = normalize_weather(WEATHER, "now")
    assert weather["temperature_c"] == 0
    assert weather["wind_speed_kmh"] == 36
    assert weather["wind_gust_kmh"] is None
    assert weather["visibility_km"] == 8
    assert weather["precipitation_mm"] == 0
    assert normalize_weather({**WEATHER, "rain": {"1h": 2}, "snow": {"1h": 1}}, "now")["precipitation_mm"] == 3


def test_api_to_database_refresh_cache_and_no_duplicates(repo):
    calls = []
    delay = [None]
    def handler(request):
        calls.append(request.url.path)
        if request.url.path.endswith("/schedules"):
            row = dict(SCHEDULE)
            if delay[0] is not None:
                row["dep_delayed"] = delay[0]
            return httpx.Response(200, json={"response": [row, row], "request": {"has_more": False}})
        if request.url.path.endswith("/airports"):
            return httpx.Response(200, json={"response": [AIRPORTS[request.url.params["iata_code"]]]})
        return httpx.Response(200, json=WEATHER)
    pipeline = Pipeline(settings(repo), repo)
    pipeline.providers.transport = httpx.MockTransport(handler)
    asyncio.run(pipeline.run())
    first = repo.query_flights()
    assert first["metadata"]["total_stored"] == 1
    assert first["metadata"]["unknown_delay_count"] == 1
    assert first["items"][0]["origin_coordinate"]["lat"] == AIRPORTS["JFK"]["lat"]
    assert first["items"][0]["dest_coordinate"]["lon"] == AIRPORTS["LAX"]["lng"]
    delay[0] = 25
    asyncio.run(pipeline.run())
    refreshed = repo.query_flights()
    assert refreshed["items"][0]["delay_minutes"] == 25
    assert refreshed["items"][0]["source"] == "airlabs"
    assert refreshed["metadata"]["total_stored"] == 1
    assert refreshed["metadata"]["last_batch"]["inserted_count"] == 0
    assert refreshed["metadata"]["last_batch"]["updated_count"] == 1
    assert refreshed["metadata"]["delay_rate_pct"] == 100
    assert calls.count("/api/v9/airports") == 2
    assert calls.count("/data/2.5/weather") == 1
    usage = LiveStore(repo).usage()
    assert sum(row["requests"] for row in usage if row["quota_group"] == "airlabs:default") == 4


def test_budget_persists_and_is_atomic(repo):
    store = LiveStore(repo)
    with ThreadPoolExecutor(max_workers=8) as workers:
        results = list(workers.map(lambda _: store.reserve("test", 3, 1), range(12)))
    assert sum(results) == 3
    reopened = LiveStore(FlightRepository(repo.database_url))
    assert not reopened.reserve("test", 3, 1)


def test_poll_window_is_shared_across_runners_and_restarts(repo):
    started = datetime(2026, 11, 18, 12, tzinfo=timezone.utc)
    workers = [LiveStore(repo) for _ in range(4)]
    with ThreadPoolExecutor(max_workers=4) as pool:
        delays = list(pool.map(lambda store: store.reserve_poll(300, started), workers))
    assert sorted(delays) == [0, 300, 300, 300]

    reopened = LiveStore(FlightRepository(repo.database_url))
    assert reopened.reserve_poll(300, started + timedelta(seconds=299)) == 1
    assert reopened.reserve_poll(300, started + timedelta(seconds=300)) == 0


def test_route_cluster_filter_runs_before_pagination_and_overview_uses_full_scope(repo):
    pipeline = Pipeline(settings(repo), repo)
    schedules = [normalize({**SCHEDULE, "flight_number": str(n), "dep_delayed": n * 10}) for n in range(1, 4)]
    asyncio.run(pipeline.ingest_payload({"source": "airlabs", "data": schedules}))
    with repo._connect_sqlite() as conn:
        conn.executescript("""
            CREATE TABLE clustering_runs (run_id TEXT, created_at TEXT);
            CREATE TABLE cluster_assignments (run_id TEXT, entity_type TEXT, entity_code TEXT, cluster_id INTEGER);
            INSERT INTO clustering_runs VALUES ('old', '2026-11-17'), ('new', '2026-11-18');
            INSERT INTO cluster_assignments VALUES ('old', 'route', 'JFK → LAX', 1), ('new', 'route', 'JFK → LAX', 2);
        """)

    scoped = repo.query_flights(source="airlabs", cluster_id=2, limit=1, offset=1, include_overview=True)
    assert len(scoped["items"]) == 1
    assert scoped["metadata"]["filtered_count"] == 3
    assert scoped["metadata"]["hourly"] == [{"hour": 10, "flights": 3, "known": 3, "delayed": 2}]
    assert scoped["metadata"]["airport_stats"][0]["flight_count"] == 3
    assert repo.query_flights(cluster_id=1)["metadata"]["filtered_count"] == 0
    assert repo.query_flights(source="legacy")["metadata"]["total_stored"] == 0


def test_overview_hourly_window_counts_flights_without_delay(repo):
    pipeline = Pipeline(settings(repo), repo)
    records = [
        normalize({**SCHEDULE, "dep_time": "2026-11-10 08:00", "dep_delayed": 40}),
        normalize({**SCHEDULE, "dep_time": "2026-11-11 10:00", "dep_delayed": 25}),
        normalize({**SCHEDULE, "dep_time": "2026-11-16 09:00"}),
        normalize({**SCHEDULE, "dep_delayed": 0}),
    ]
    asyncio.run(pipeline.ingest_payload({"source": "airlabs", "data": records}))

    latest = repo.query_flights(source="airlabs", include_overview=True)["metadata"]
    assert latest["hourly"] == [{"hour": 10, "flights": 1, "known": 1, "delayed": 0}]

    recent = repo.query_flights(source="airlabs", include_overview=True, hourly_days=7, limit=1)["metadata"]
    assert recent["hourly_date_from"] == "2026-11-11"
    assert recent["last_flight_date"] == "2026-11-17"
    assert recent["filtered_count"] == 4
    assert recent["hourly"] == [
        {"hour": 9, "flights": 1, "known": 0, "delayed": 0},
        {"hour": 10, "flights": 2, "known": 2, "delayed": 1},
    ]


def test_billing_cycle():
    assert quota_period(datetime(2026, 11, 17, tzinfo=timezone.utc), 18) == "2026-10-18"
    assert quota_period(datetime(2026, 11, 18, tzinfo=timezone.utc), 18) == "2026-11-18"


def test_missing_keys_does_not_call_network(repo):
    configured = Settings(database_url=repo.database_url, airlabs_api_key="", airlabs_accounts="", openweather_api_key="")
    providers = LiveProviders(configured, repo, httpx.MockTransport(lambda _: pytest.fail("unexpected network call")))
    assert asyncio.run(providers.fetch())["data"] == []
    assert any("missing AirLabs key" in w for w in providers.last_status["warnings"])


def test_quota_error_redacted_and_cooldown_survives_restart(repo):
    calls = []
    def handler(request):
        calls.append(1)
        return httpx.Response(200, json={"error": {"code": "month_limit_exceeded", "message": "secret test-key"}})
    for _ in range(2):
        providers = LiveProviders(settings(repo), repo, httpx.MockTransport(handler))
        assert asyncio.run(providers.fetch())["data"] == []
        assert "test-key" not in json.dumps(providers.last_status)
    assert len(calls) == 1


@pytest.mark.parametrize("status_code", [200, 429])
def test_airlabs_provider_quota_mode_skips_local_counter_and_allows_key_rotation(repo, status_code):
    config = settings(repo, airlabs_airports="JFK", airlabs_enforce_local_budget=False,
                      airlabs_monthly_budget=1, oag_api_key="")
    store = LiveStore(repo)
    store.migrate()
    assert store.reserve("airlabs:default", 1, 1)
    store.cache("block:airlabs:default", {"until": (datetime.now(timezone.utc) + timedelta(days=1)).timestamp()})
    calls = []

    def handler(request):
        key = request.url.params["api_key"]
        calls.append(key)
        if key == "test-key":
            return httpx.Response(status_code, json={"error": {"code": "month_limit_exceeded", "message": key}})
        return httpx.Response(200, json={"response": []})

    transport = httpx.MockTransport(handler)
    first = LiveProviders(config, repo, transport)
    asyncio.run(first.fetch())
    assert "default/JFK: airlabs: month_limit_exceeded" in first.last_status["warnings"]

    restarted = LiveProviders(config, repo, transport)
    asyncio.run(restarted.fetch())
    assert "default/JFK: airlabs: month_limit_exceeded (temporarily paused)" in restarted.last_status["warnings"]

    rotated = config.model_copy(update={"airlabs_api_key": SecretStr("replacement-key")})
    replacement = LiveProviders(rotated, repo, transport)
    asyncio.run(replacement.fetch())
    assert replacement.last_status["schedule_requests_succeeded"] == 1
    assert calls == ["test-key", "replacement-key"]
    assert [row["requests"] for row in store.usage() if row["quota_group"] == "airlabs:default"] == [1]


def test_pagination_is_capped_and_counted(repo):
    providers = LiveProviders(settings(repo, airlabs_max_pages=2), repo, httpx.MockTransport(
        lambda _: httpx.Response(200, json={"response": [], "request": {"has_more": True}})))
    asyncio.run(providers.fetch())
    assert providers.last_status["schedule_requests_succeeded"] == 2
    assert any("partial" in warning for warning in providers.last_status["warnings"])


@pytest.mark.parametrize("repeated_page", [False, True])
def test_full_schedule_pagination(repo, repeated_page):
    offsets = []

    def handler(request):
        if request.url.path.endswith("/airports"):
            return httpx.Response(200, json={"response": [AIRPORTS[request.url.params["iata_code"]]]})
        if not request.url.path.endswith("/schedules"):
            return httpx.Response(200, json=WEATHER)
        offset = int(request.url.params["offset"])
        offsets.append(offset)
        assert offset in (0, 50)
        flight_number = "123" if offset == 0 or repeated_page else "124"
        return httpx.Response(200, json={
            "response": [{**SCHEDULE, "flight_number": flight_number}],
            "request": {"has_more": offset == 0 or repeated_page},
        })

    pipeline = Pipeline(settings(repo, airlabs_max_pages=0), repo)
    pipeline.providers.transport = httpx.MockTransport(handler)
    asyncio.run(pipeline.run())

    assert offsets == [0, 50]
    assert repo.query_flights()["metadata"]["total_stored"] == (1 if repeated_page else 2)
    assert any("pagination stopped advancing" in warning
               for warning in pipeline.providers.last_status["warnings"]) == repeated_page


def test_latest_poll_includes_raw_when_all_rows_are_rejected(repo):
    from fastapi.testclient import TestClient
    from app.main import create_app

    schedule_rows = [SCHEDULE]

    def handler(request):
        if request.url.path.endswith("/schedules"):
            return httpx.Response(200, json={"response": schedule_rows, "request": {"has_more": False}})
        if request.url.path.endswith("/airports"):
            return httpx.Response(200, json={"response": [AIRPORTS[request.url.params["iata_code"]]]})
        return httpx.Response(200, json=WEATHER)

    configured = settings(repo, scheduler_enabled=False)
    pipeline = Pipeline(configured, repo)
    pipeline.providers.transport = httpx.MockTransport(handler)
    with TestClient(create_app(configured, pipeline)) as client:
        assert client.post("/run").status_code == 200
        first = client.get("/poll/latest").json()["data"]
        assert first["batch"]["inserted_count"] == 1

        schedule_rows[:] = [{**SCHEDULE, "dep_iata": "LAX"}]
        assert client.post("/run").status_code == 200
        latest = client.get("/poll/latest").json()["data"]

    assert latest["batch"]["batch_id"] != first["batch"]["batch_id"]
    assert latest["batch"]["inserted_count"] == latest["batch"]["updated_count"] == 0
    assert [row["processing_status"] for row in latest["raw"]] == ["rejected"]
    assert latest["processed"] == []
    assert repo.query_flights()["metadata"]["total_stored"] == 1


def test_latest_poll_prioritizes_changed_flights(repo):
    from fastapi.testclient import TestClient
    from app.main import create_app

    unchanged = {**SCHEDULE, "flight_number": "101", "dep_time": "2026-11-17 09:00"}
    changed = {**SCHEDULE, "flight_number": "103", "dep_delayed": 5, "arr_estimated": "2026-11-17 13:15"}
    inserted = {**SCHEDULE, "flight_number": "102", "dep_time": "2026-11-17 09:30"}
    schedule_rows = [unchanged, changed]

    def handler(request):
        if request.url.path.endswith("/schedules"):
            return httpx.Response(200, json={"response": schedule_rows, "request": {"has_more": False}})
        if request.url.path.endswith("/airports"):
            return httpx.Response(200, json={"response": [AIRPORTS[request.url.params["iata_code"]]]})
        return httpx.Response(200, json=WEATHER)

    configured = settings(repo, scheduler_enabled=False)
    pipeline = Pipeline(configured, repo)
    pipeline.providers.transport = httpx.MockTransport(handler)
    with TestClient(create_app(configured, pipeline)) as client:
        assert client.post("/run").status_code == 200
        schedule_rows[:] = [unchanged, inserted, {**changed, "arr_estimated": "2026-11-17 13:35",
                                                  "dep_estimated": "2026-11-17 10:05"}]
        assert client.post("/run").status_code == 200
        latest = client.get("/poll/latest").json()["data"]

    assert [(row["flight_code"], row["batch_action"]) for row in latest["processed"]] == [
        ("AA 103", "updated"), ("AA 102", "inserted"), ("AA 101", "unchanged"),
    ]
    assert latest["processed"][0]["delay_minutes"] == 5
    assert latest["raw"][0]["flight_number"] == "103"
    for flight in (latest["raw"][0], latest["processed"][0]):
        assert flight["arr_estimated"] == "2026-11-17 13:35"
        assert flight["dep_estimated"] == "2026-11-17 10:05"
        assert flight["previous_estimates"] == {"arr_estimated": "2026-11-17 13:15", "dep_estimated": None}
    assert latest["processed"][-1]["previous_estimates"] == {}


def test_shared_quota_and_airport_assignment(repo):
    config = settings(repo)
    config.airlabs_accounts = SecretStr(json.dumps([
        {"name": "a", "key": "a-secret", "airports": ["JFK"], "quota_group": "team"},
        {"name": "b", "key": "b-secret", "airports": ["ORD"], "quota_group": "team"},
    ]))
    accounts = accounts_from_settings(config)
    assert accounts[0].quota_group == accounts[1].quota_group
    assert "a-secret" not in repr(accounts)
    config.airlabs_accounts = SecretStr('[{"name":"a","key":"x","airports":["JFK","JFK"]}]')
    with pytest.raises(ValueError):
        accounts_from_settings(config)


def test_migration_preserves_existing_sqlite_rows(tmp_path):
    path = tmp_path / "old.db"
    old_schema = SCHEMA_SQL.replace("delay_minutes REAL,", "delay_minutes REAL NOT NULL,").replace("is_delayed INTEGER,", "is_delayed INTEGER NOT NULL,")
    with sqlite3.connect(path) as conn:
        conn.executescript(old_schema)
        conn.execute("INSERT INTO ingested_flights (flight_key,fl_date,op_unique_carrier,op_carrier_fl_num,flight_code,origin,dest,route,delay_minutes,delay_status,is_delayed,fetched_at,ingested_at) VALUES ('old','2025-01-01','AA','1','AA 1','JFK','LAX','JFK-LAX',5,'on_time',0,'2025-01-01','2025-01-01')")
    repo = FlightRepository("sqlite:///" + str(path))
    assert repo.query_flights()["metadata"]["total_stored"] == 1
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE ingested_flights SET delay_minutes=NULL,is_delayed=NULL")


def test_operating_codeshare_key():
    operating = normalize(SCHEDULE)
    marketed = normalize({**SCHEDULE, "airline_iata": "BA", "flight_number": "999", "cs_airline_iata": "AA", "cs_flight_number": "123"})
    assert operating["FLIGHT_KEY"] == marketed["FLIGHT_KEY"]


def test_health_and_raw_endpoints_without_secrets(repo):
    from fastapi.testclient import TestClient
    from unittest.mock import AsyncMock
    from app.main import create_app
    configured = settings(repo, scheduler_enabled=False)
    pipeline = Pipeline(configured, repo)
    asyncio.run(pipeline.ingest_payload({"source": "airlabs", "data": [normalize(SCHEDULE)]}))
    pipeline.run = AsyncMock(return_value=None)
    with TestClient(create_app(configured, pipeline)) as client:
        assert client.get("/health").json()["data"]["source"] == "airlabs"
        raw = client.get("/raw").json()["data"]
        assert raw["total"] == 1
        assert raw["data"][0]["raw"] == SCHEDULE
        assert client.get("/raw?cursor=-1").status_code == 422
        providers = client.get("/providers")
        assert "test-key" not in providers.text
        run = client.post("/run")
        assert run.status_code == 200
        assert run.json()["data"]["status"] == "completed"
        assert client.get("/providers").json()["data"]["usage"] == providers.json()["data"]["usage"] == []


def test_scheduler_can_pause_an_active_run_and_stays_off_after_restart(repo, monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import create_app

    configured = settings(repo, scheduler_enabled=False)
    pipeline = Pipeline(configured, repo)
    started = Event()
    completed = Event()
    release = asyncio.Event()

    async def run():
        started.set()
        await release.wait()
        completed.set()

    monkeypatch.setattr(pipeline, "run", run)
    with TestClient(create_app(configured, pipeline)) as client:
        assert client.get("/health").json()["data"]["scheduler_enabled"] is False
        assert client.post("/scheduler", json={"enabled": "true"}).status_code == 422
        assert client.post("/scheduler", json={"enabled": True}).json()["data"]["scheduler_enabled"] is True
        assert started.wait(timeout=3)

        paused = client.post("/scheduler", json={"enabled": False}).json()["data"]
        assert paused["scheduler_enabled"] is False
        assert paused["next_run_in_seconds"] is None
        assert paused["job_running"] is True
        client.portal.call(release.set)
        assert completed.wait(timeout=3)
        assert client.get("/jobs/latest").json()["data"]["status"] == "completed"

    restarted = configured.model_copy(update={"scheduler_enabled": True})
    restarted_pipeline = Pipeline(restarted, repo)
    monkeypatch.setattr(restarted_pipeline, "run", run)
    app = create_app(restarted, restarted_pipeline)

    async def wait_for_countdown():
        async with asyncio.timeout(3):
            while app.state.runner.next_scheduled_run is None:
                await asyncio.sleep(0.01)

    with TestClient(app) as client:
        health = client.get("/health").json()["data"]
        assert health["scheduler_enabled"] is False
        assert health["next_run_in_seconds"] is None
        assert client.get("/jobs/latest").json()["data"] is None

        assert client.post("/scheduler", json={"enabled": True}).json()["data"]["scheduler_enabled"] is True
        client.portal.call(wait_for_countdown)
        assert 0 < client.get("/health").json()["data"]["next_run_in_seconds"] <= configured.job_interval_seconds
        assert client.get("/jobs/latest").json()["data"] is None
        assert client.post("/scheduler", json={"enabled": False}).json()["data"]["next_run_in_seconds"] is None


def test_failed_source_preserves_previous_flights(repo):
    pipeline = Pipeline(settings(repo), repo)
    asyncio.run(pipeline.ingest_payload({"source": "airlabs", "data": [normalize(SCHEDULE)]}))
    pipeline.providers.transport = httpx.MockTransport(lambda _: httpx.Response(503, text="secret test-key"))
    output = asyncio.run(pipeline.run())
    assert len(output.items) == 1
    assert output.items[0]["delay_minutes"] is None
    assert "test-key" not in json.dumps(output.metadata)


def test_partial_failure_keeps_other_account_working(repo):
    from pydantic import SecretStr
    config = settings(repo)
    config.airlabs_accounts = SecretStr(json.dumps([
        {"name": "bad", "key": "bad-key", "airports": ["ORD"]},
        {"name": "good", "key": "good-key", "airports": ["JFK"]},
    ]))
    def handler(request):
        if request.url.params.get("api_key") == "bad-key":
            return httpx.Response(401)
        if request.url.path.endswith("/schedules"):
            return httpx.Response(200, json={"response": [SCHEDULE]})
        if request.url.path.endswith("/airports"):
            return httpx.Response(200, json={"response": [AIRPORTS[request.url.params["iata_code"]]]})
        return httpx.Response(200, json=WEATHER)
    providers = LiveProviders(config, repo, httpx.MockTransport(handler))
    assert len(asyncio.run(providers.fetch())["data"]) == 1
    assert any("bad/ORD" in message for message in providers.last_status["warnings"])


def test_postgres_outcome_binding_preserves_missing_values():
    record = normalize({**SCHEDULE, "arr_delayed": 20})
    flight = Flight.model_validate({**record,
        "TAIL_NUM": None, "ORIGIN_AIRPORT_ID": 1, "ORIGIN_AIRPORT_SEQ_ID": 101,
        "ORIGIN_CITY_MARKET_ID": 199, "DEST_AIRPORT_ID": 2, "DEST_AIRPORT_SEQ_ID": 201,
        "DEST_CITY_MARKET_ID": 299, "LIVE": True,
    })
    params = outcome_params(flight, 1)
    assert params["dep_delay_min"] is None and params["arr_delay_min"] is None


def test_oag_tomorrow_fetches_caches_and_preserves_airlabs_on_error(repo):
    from pydantic import SecretStr
    from app.providers import normalize_oag_flight

    oag_item = {
        "carrier": {"iata": "AA", "icao": "AAL"},
        "flightNumber": 171,
        "flightType": "Scheduled",
        "departure": {
            "airport": {"iata": "JFK", "icao": "KJFK"},
            "country": {"code": "US"},
            "date": {"local": "2026-11-25", "utc": "2026-11-25"},
            "time": {"local": "06:00", "utc": "11:00"},
        },
        "arrival": {
            "airport": {"iata": "LAX", "icao": "KLAX"},
            "country": {"code": "US"},
            "date": {"local": "2026-11-25", "utc": "2026-11-25"},
            "time": {"local": "09:28", "utc": "17:28"},
        },
        "elapsedTime": 388,
        "distance": {"greatCircleMiles": 2469.0},
    }
    rec = normalize_oag_flight(oag_item, "2026-11-24T12:00:00+00:00")
    assert rec["FLIGHT_KEY"] == "oag:2026-11-25:AA:171:JFK:LAX:0600"
    assert rec["DISTANCE"] == 2469.0
    assert rec["CRS_ELAPSED_TIME"] == 388.0
    assert rec["_details"]["source"] == "oag"

    oag_calls = []

    def handler(request):
        if request.url.host == "api.oag.com":
            oag_calls.append((dict(request.url.params), request.headers.get("subscription-key")))
            return httpx.Response(200, json={"data": [oag_item], "paging": {"limit": 10, "totalCount": 1}})
        if request.url.path.endswith("/schedules"):
            return httpx.Response(200, json={"response": [SCHEDULE]})
        if request.url.path.endswith("/airports"):
            return httpx.Response(200, json={"response": [AIRPORTS[request.url.params["iata_code"]]]})
        return httpx.Response(200, json=WEATHER)

    config = settings(repo)
    config.oag_api_key = SecretStr("oag-secret-key")
    config.oag_tomorrow_max_pages = 2
    providers = LiveProviders(config, repo, httpx.MockTransport(handler))

    first = asyncio.run(providers.fetch())
    assert len(first["data"]) == 2
    assert {r["_details"]["source"] for r in first["data"]} == {"airlabs", "oag"}
    assert len(oag_calls) == 1
    assert oag_calls[0][0]["ArrivalCountryCode"] == "US"
    assert oag_calls[0][0]["Codeshare"] == "Operating"
    assert oag_calls[0][1] == "oag-secret-key"

    # Second fetch within oag_cache_seconds should use cache and not call OAG again
    second = asyncio.run(providers.fetch())
    assert len(oag_calls) == 1
    assert len(second["data"]) == 1  # only AirLabs row returned; OAG already cached/ingested

    # Verify OAG secret key is never persisted in raw archive
    with providers.raw_store.connect() as conn:
        raw_rows = conn.execute("SELECT request_params, payload_json FROM raw_api_responses WHERE provider='oag'").fetchall()
    assert len(raw_rows) == 1
    assert "oag-secret-key" not in json.dumps([dict(r) for r in raw_rows])
