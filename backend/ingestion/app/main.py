import asyncio
from contextlib import asynccontextmanager, suppress
import json
import logging
from typing import Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, StrictBool

from app.api_response import configure_api
from app.config import Settings
from app.jobs import JobAlreadyRunning, JobRunner
from app.pipeline import Pipeline
from app.schemas import Job, Results
from app.live_store import LiveStore

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


class SchedulerUpdate(BaseModel):
    enabled: StrictBool = Field(description="true bật lịch ingestion, false tắt lịch; không hủy lượt đang chạy.", examples=[False])


def schedule_estimates(flight, previous):
    estimates = {field: flight.get(field) for field in ("dep_estimated", "arr_estimated")}
    return {
        **estimates,
        "previous_estimates": {
            field: previous.get(field) for field, value in estimates.items()
            if previous is not None and previous.get(field) != value
        },
    }


def raw_schedule_key(flight):
    return tuple(flight[field] for field in ("airline_iata", "flight_number", "dep_iata", "arr_iata", "dep_time"))


def raw_scalar_at(payload, *path):
    value = payload
    for key in path:
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    return value if type(value) in (str, int, float) else None


def create_app(settings: Settings | None = None, pipeline: Pipeline | None = None) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        active_pipeline = pipeline if pipeline is not None else Pipeline(settings=settings)
        enabled = await asyncio.to_thread(active_pipeline.providers.store.scheduler_enabled, settings.scheduler_enabled)
        runner = JobRunner(settings.service_name, active_pipeline, scheduler_enabled=enabled)
        app.state.runner = runner
        task = asyncio.create_task(
            runner.schedule(settings.job_interval_seconds, run_on_startup=settings.run_on_startup)
        )
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    app = FastAPI(
        title="Flight Ingestion Service",
        description='Thu thập AirLabs/OpenWeather, lưu response vào raw database trước khi chuẩn hóa chuyến bay và thời tiết vào processed database. Các GET đọc dữ liệu đã lưu; POST /run có thể gọi nhà cung cấp và tiêu ngân sách API.',
        version="1.1.0",
        root_path=settings.root_path,
        lifespan=lifespan,
    )
    configure_api(app)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    def scheduler_status(runner: JobRunner):
        deadline = runner.next_scheduled_run
        return {
            "scheduler_enabled": runner.scheduler_enabled,
            "job_interval_seconds": settings.job_interval_seconds,
            "next_run_in_seconds": (
                max(0, deadline - asyncio.get_running_loop().time()) if deadline is not None else None
            ),
            "job_running": runner.latest is not None and runner.latest.status == "running",
        }

    @app.get("/health", tags=["operations"], summary='Kiểm tra service và lịch nạp dữ liệu')
    async def health():
        """
        Trả trạng thái tiến trình, lịch ingestion, thời gian chờ lượt kế tiếp, job đang chạy và
        trạng thái nguồn gần nhất. Không gọi AirLabs/OpenWeather và không phải phép kiểm tra kết nối
        DB đầy đủ.
        """
        runner: JobRunner = app.state.runner
        return {
            "status": "ok",
            "service": settings.service_name,
            **scheduler_status(runner),
            "source": "airlabs",
            "provider_status": runner.pipeline.providers.last_status,
            "storage": runner.pipeline.repository.storage_type,
            "raw_database": runner.pipeline.raw_store.database_name,
        }

    @app.post("/scheduler", tags=["operations"], summary='Bật hoặc tắt nạp dữ liệu tự động')
    async def update_scheduler(update: SchedulerUpdate):
        """
        Gửi enabled=true để bật hoặc enabled=false để tắt scheduler. Lựa chọn được lưu trong DB để
        dùng sau khi khởi động lại. Tắt lịch không hủy job đang chạy; bật lại vẫn tuân thủ khoảng
        cách tối thiểu giữa các lượt. Đây là thao tác ghi.
        """
        runner: JobRunner = app.state.runner
        await runner.set_scheduler_enabled(update.enabled)
        return scheduler_status(runner)

    @app.get("/providers", tags=["operations"], summary='Xem trạng thái và ngân sách nhà cung cấp')
    async def providers():
        """
        Đọc trạng thái ingestion đã cache cùng bộ đếm sử dụng AirLabs/OpenWeather trong DB. Không
        gọi nhà cung cấp để lấy quota trực tiếp; số đếm chỉ phản ánh request ứng dụng đã theo dõi.
        """
        store = app.state.runner.pipeline.providers.store
        status, _ = await asyncio.to_thread(store.cached, "ingestion_status")
        return {"status": status, "usage": await asyncio.to_thread(store.usage)}

    @app.get("/raw", tags=["results"], summary='Xem chuyến bay raw đã lưu')
    async def raw_flights(cursor: int = Query(0, ge=0), window_size: int = Query(12, ge=1, le=100)):
        """
        Đọc các dòng gốc trong raw database, mới nhất trước, kèm trạng thái xử lý và liên kết
        processed. cursor là số dòng bỏ qua (offset), không phải raw_id; window_size là kích thước
        trang. Không gọi lại AirLabs.
        """
        return await asyncio.to_thread(app.state.runner.pipeline.raw_store.flights, cursor, window_size)

    @app.get("/raw/batches", tags=["results"], summary='Liệt kê các response schedules gần nhất')
    async def raw_flight_batches(limit: int = Query(20, ge=1, le=50)):
        """
        Trả tối đa limit bản response schedules đã lưu để chọn response_id và xem dữ liệu raw theo
        từng response.
        """
        rows = await asyncio.to_thread(app.state.runner.pipeline.raw_store.flight_batches, limit)
        return {"items": rows}

    @app.get("/poll/latest", tags=["results"], summary='Đối chiếu lượt nạp schedules mới nhất')
    async def latest_schedule_poll():
        """
        Đọc batch AirLabs mới nhất và các dòng raw/processed tương ứng. So sánh giờ ước tính với
        lượt trước để đánh dấu thay đổi; ưu tiên bản ghi cập nhật hoặc mới. Khi chưa có batch, trả
        batch=null cùng các danh sách rỗng.
        """
        active = app.state.runner.pipeline

        def read():
            store = LiveStore(active.repository)
            with store.connect() as conn:
                if active.repository.is_postgres:
                    conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                batches = conn.execute("""
                    SELECT batch_id, fetched_at, created_at, inserted_count, updated_count FROM ingestion_batches
                    WHERE source='airlabs' ORDER BY created_at DESC, batch_id DESC LIMIT 2
                """).fetchall()
                if not batches:
                    return {"batch": None, "raw": [], "processed": []}
                batch = batches[0]
                rows = conn.execute(store.sql("""
                    SELECT flight_key, flight_code, origin, dest, fl_date, crs_dep_time,
                           crs_arr_time, distance, delay_minutes, delay_status, batch_action
                    FROM ingested_flights WHERE fetched_at=? AND raw_response_id IS NOT NULL
                    ORDER BY origin, crs_dep_time, flight_key
                """), (batch["fetched_at"],)).fetchall()
            raw = active.raw_store.schedule_poll_rows(batch["fetched_at"], batch["created_at"])
            previous = []
            if raw and len(batches) > 1:
                previous = active.raw_store.schedule_poll_rows(batches[1]["fetched_at"], batches[1]["created_at"])

            previous_raw = {raw_schedule_key(row): row for row in previous}
            current_processed = {row["processed_flight_key"]: row for row in raw if row["processing_status"] == "processed"}
            previous_processed = {row["processed_flight_key"]: row for row in previous if row["processing_status"] == "processed"}
            processed = []
            for row in rows:
                key = row["flight_key"]
                current = current_processed.get(key)
                previous_flight = previous_processed.get(key) if current is not None else None
                flight = {**dict(row), "arr_time": current.get("arr_time") if current else None,
                          **schedule_estimates(current or {}, previous_flight)}
                if flight["previous_estimates"] and flight["batch_action"] != "inserted":
                    flight["batch_action"] = "updated"
                processed.append(flight)
            processed.sort(key=lambda row: {"updated": 0, "inserted": 1}.get(row["batch_action"], 2))

            for row in raw:
                row.update(schedule_estimates(row, previous_raw.get(raw_schedule_key(row))))
                row.pop("processed_flight_key")
            raw.sort(key=lambda row: not row["previous_estimates"])
            return {"batch": dict(batch), "raw": raw, "processed": processed}

        return await asyncio.to_thread(read)

    @app.get("/raw/batches/{response_id}", tags=["results"], summary='Xem dữ liệu raw trong một response')
    async def raw_flight_batch(response_id: str, offset: int = Query(0, ge=0),
                               limit: int = Query(5, ge=1, le=100)):
        """
        Dùng response_id từ GET /raw/batches để phân trang các dòng raw bằng offset/limit.
        has_processed cho biết bản ghi processed liên kết còn tồn tại trong DB hiện tại.
        """
        active = app.state.runner.pipeline

        def read():
            result = active.raw_store.flight_batch_rows(response_id, offset, limit)
            keys = sorted({item["processed_flight_key"] for item in result["items"] if item["processed_flight_key"]})
            present = set()
            if keys:
                store = LiveStore(active.repository)
                placeholders = ", ".join("?" for _ in keys)
                with store.connect() as conn:
                    rows = conn.execute(store.sql(
                        f"SELECT flight_key FROM ingested_flights WHERE flight_key IN ({placeholders})"
                    ), keys).fetchall()
                present = {row["flight_key"] for row in rows}
            for item in result["items"]:
                item["has_processed"] = item["processed_flight_key"] in present
            return result

        return await asyncio.to_thread(read)

    @app.get("/raw/{raw_id}/comparison", tags=["results"], summary='So sánh một dòng raw với processed hiện tại')
    async def compare_flight(raw_id: int):
        """
        Dùng raw_id từ danh sách raw để xem dữ liệu gốc, bản chuẩn hóa và đối chiếu từng trường.
        matches_current_source cho biết processed còn trỏ tới đúng response và dòng raw này. Trả 404
        nếu raw_id không tồn tại.
        """
        active = app.state.runner.pipeline
        def read():
            raw = active.raw_store.flight(raw_id)
            if raw is None:
                raise HTTPException(404, "Raw flight not found")
            store = LiveStore(active.repository)
            with store.connect() as conn:
                found = conn.execute(store.sql("""
                    SELECT f.*, d.payload AS comparison_payload
                    FROM ingested_flights f LEFT JOIN live_flight_details d USING (flight_key)
                    WHERE f.flight_key=?
                """),
                    (raw["processed_flight_key"],)).fetchone()
            processed = dict(found) if found else None
            payload = processed.pop("comparison_payload") if processed is not None else None
            details = json.loads(payload) if payload else {}
            actual_delay = details.get("dep_delay_min") if details.get("flight_status") == "landed" else None
            original = raw["raw"]
            fields = (
                ("Hãng bay", "airline_iata", ("carrier", "iata"), "op_unique_carrier"),
                ("Số hiệu", "flight_number", ("flightNumber",), "op_carrier_fl_num"),
                ("Giờ khởi hành", "dep_time", ("departure", "time", "local"), "crs_dep_time"),
                ("Giờ đến", "arr_time", ("arrival", "time", "local"), "crs_arr_time"),
                ("Khoảng cách (dặm)", "distance", ("distance", "greatCircleMiles"), "distance"),
                ("Thời lượng (phút)", "duration", ("elapsedTime",), "crs_elapsed_time"),
            )
            comparisons = []
            for label, airlabs_field, oag_path, target in fields:
                raw_value = raw_scalar_at(original, *oag_path)
                if raw_value is None:
                    raw_value = raw_scalar_at(original, airlabs_field)
                comparisons.append({"label": label, "raw": raw_value,
                    "processed": processed.get(target) if processed else None})
            comparisons.append({"label": "Chậm khởi hành thực tế (phút)", "raw": None, "processed": actual_delay})
            return {"raw": raw, "processed": processed,
                "matches_current_source": bool(processed and processed.get("raw_response_id") == raw["response_id"]
                    and processed.get("raw_row_index") == raw["row_index"]),
                "fields": comparisons,
                "departure_delay_minutes": actual_delay}
        return await asyncio.to_thread(read)

    @app.get("/weather", tags=["results"], summary='Xem thời tiết raw và processed')
    async def weather(limit: int = Query(12, ge=1, le=100)):
        """
        Trả các quan trắc thời tiết sân bay đã lưu, mới nhất trước, kèm response raw liên kết. limit
        giới hạn số quan trắc. Không gửi request OpenWeather mới.
        """
        active = app.state.runner.pipeline
        def read():
            store = LiveStore(active.repository)
            with store.connect() as conn:
                rows = conn.execute(store.sql("""SELECT * FROM airport_weather
                    ORDER BY observed_at DESC,airport_code LIMIT ?"""), (limit,)).fetchall()
            items = []
            for row in rows:
                processed = dict(row)
                processed.pop("raw_json", None)
                raw = active.raw_store.weather(processed.get("raw_response_id"))
                items.append({"raw": raw, "processed": processed})
            return {"items": items}
        return await asyncio.to_thread(read)

    @app.get("/results", response_model=Results, tags=["results"], summary='Tra cứu chuyến bay đã chuẩn hóa')
    @app.get("/flights", response_model=Results, tags=["results"], summary='Tra cứu chuyến bay đã chuẩn hóa')
    async def results(
        origin: str | None = Query(default=None, description="Filter by origin airport IATA code"),
        dest: str | None = Query(default=None, description="Filter by destination airport IATA code"),
        carrier: str | None = Query(default=None, description="Filter by carrier code (e.g. AA, DL, UA, WN)"),
        status: str | None = Query(default=None, description="Filter by delay_status: on_time, moderate_delay, severe_delay"),
        search: str | None = Query(default=None, description="Search by flight code, airport, carrier, or tail number"),
        sort: str | None = Query(default="time", description="Sort by: time, delay, distance"),
        limit: int = Query(default=5, ge=1, le=1000, description="Max records to return"),
        offset: int = Query(default=0, ge=0, description="Pagination offset"),
        source: Literal["all", "airlabs", "legacy", "combined"] = "all",
        cluster_id: int | None = Query(default=None, ge=0),
        overview: bool = False,
        hourly_days: int = Query(1, ge=1, le=30, description="Days ending on the latest matching flight date for hourly overview"),
    ):
        """
        Đọc chuyến bay đã lưu với bộ lọc sân bay, hãng, trạng thái, nguồn, cụm và từ khóa; hỗ trợ
        sắp xếp và phân trang. overview=true bổ sung tổng quan; hourly_days chọn số ngày kết thúc ở
        ngày bay mới nhất khớp bộ lọc. /results và /flights là hai đường dẫn cùng chức năng. Không
        gọi nhà cung cấp. ready=false nghĩa là chưa có dữ liệu sẵn sàng.
        """
        runner: JobRunner = app.state.runner
        return await asyncio.to_thread(
            runner.get_results,
            origin=origin,
            dest=dest,
            carrier=carrier,
            status=status,
            search=search,
            sort=sort,
            limit=limit,
            offset=offset,
            source=source,
            cluster_id=cluster_id,
            include_overview=overview,
            hourly_days=hourly_days,
        )

    @app.delete("/flights", tags=["operations"], summary='Xóa dữ liệu ingestion để reset demo')
    async def clear_flights():
        """
        THAO TÁC XÓA: xóa toàn bộ ingested_flights, ingestion_batches và live_flight_details trong
        repository. Trả số chuyến đã xóa. Dùng cho reset demo; không phải API lọc/xóa một chuyến và
        không có bước hoàn tác trong endpoint.
        """
        runner: JobRunner = app.state.runner
        deleted = await asyncio.to_thread(runner.pipeline.repository.clear_all)
        return {"status": "cleared", "deleted_records": deleted}

    @app.post("/run", response_model=Job, tags=["operations"], summary='Chạy một lượt thu thập dữ liệu')
    async def run():
        """
        Chạy pipeline ingestion ngay và chờ hoàn tất: gọi nguồn AirLabs/OpenWeather theo cấu hình,
        quota, cache và khoảng cách lượt nạp; lưu response raw rồi chuẩn hóa vào processed. Có thể
        tiêu ngân sách API và ghi DB. Trả job, không trả danh sách chuyến. Trả 409 khi job đã chạy;
        500 khi pipeline lỗi. Sau đó đọc /flights, /providers và /jobs/latest.
        """
        runner: JobRunner = app.state.runner
        try:
            return await runner.run_once()
        except JobAlreadyRunning as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail="Pipeline failed; see service logs.") from exc

    @app.get("/jobs/latest", response_model=Job | None, tags=["operations"], summary='Xem job gần nhất')
    async def latest_job():
        """
        Trả job gần nhất trong tiến trình hiện tại: trạng thái, thời điểm bắt đầu/kết thúc và lỗi
        nếu có. Trả null khi chưa chạy job; lịch sử này không tồn tại qua lần khởi động lại.
        """
        return app.state.runner.latest

    return app


app = create_app()
