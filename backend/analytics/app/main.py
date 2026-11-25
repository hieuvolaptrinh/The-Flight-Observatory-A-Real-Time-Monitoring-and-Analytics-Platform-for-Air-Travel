import asyncio
from contextlib import asynccontextmanager, suppress
from datetime import date
import logging
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Query
from pydantic import BaseModel, Field

from app.api_response import configure_api
from app.config import Settings
from app.forecast import forecast, schedule_forecasts
from app.jobs import JobAlreadyRunning, JobRunner
from app.pipeline import Pipeline, summary
from app.schemas import Job, PipelineOutput, Results

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


class DateWindow(BaseModel):
    date_from: date | None = Field(None, description="Ngày đầu, được tính vào khoảng (YYYY-MM-DD). Gửi cùng date_to hoặc bỏ cả hai để dùng snapshot mặc định.")
    date_to: date | None = Field(None, description="Ngày cuối, không tính vào khoảng. Khoảng date_from đến date_to phải dài 1–1096 ngày.")

    def bounds(self):
        start, end = self.date_from, self.date_to
        if (start is None) != (end is None) or (start and end and not 1 <= (end - start).days <= 1096):
            raise HTTPException(422, "Provide both dates with an exclusive end, spanning 1 to 1096 days")
        return start, end


class Page(DateWindow):
    limit: int = Field(5, ge=1, le=500, description="Số dòng tối đa trong trang; xem has_more để biết còn dữ liệu.")
    offset: int = Field(0, ge=0, description="Số dòng bỏ qua trước khi lấy trang.")

    def response(self, rows, **metadata):
        return {"items": rows[:self.limit], "limit": self.limit, "offset": self.offset,
                "has_more": len(rows) > self.limit, **metadata}

    def slice(self, rows):
        return rows[self.offset:self.offset + self.limit + 1]


class Chart(Page):
    grain: Literal["day", "week", "month"] = Field("day", description="Độ hạt ngày, tuần hoặc tháng.")
    period_start: date | None = Field(None, description="Lọc đúng mốc bắt đầu kỳ từ dữ liệu trả về; bỏ trống để lấy mọi kỳ.")


class Component(Page):
    grain: Literal["auto", "week", "month"] = Field("auto", description="auto chọn độ hạt phù hợp với độ dài dữ liệu; hoặc yêu cầu tuần/tháng.")


def create_app(settings: Settings | None = None, pipeline: Pipeline | None = None) -> FastAPI:
    settings = settings or Settings()
    active = pipeline if pipeline is not None else Pipeline(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        runner = JobRunner(settings.service_name, active)
        app.state.runner = runner
        tasks = []
        if settings.scheduler_enabled:
            tasks.append(asyncio.create_task(runner.schedule(settings.job_interval_seconds)))
            if settings.gemini_api_key:
                tasks.append(asyncio.create_task(schedule_forecasts(active)))
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            for task in tasks:
                with suppress(asyncio.CancelledError):
                    await task

    app = FastAPI(
        title=settings.service_name,
        description='Phân tích lịch bay đã lưu trong PostgreSQL: snapshot biểu đồ, xu hướng, mùa vụ và tương quan. Dự báo lưu lượng ngày mai dùng Gemini trên mẫu lịch bay thu thập được, khác với dự đoán trễ chuyến của Prediction.',
        version="0.1.0",
        root_path=settings.root_path,
        lifespan=lifespan,
    )
    configure_api(app)

    @app.get("/health", tags=["operations"], summary='Kiểm tra service phân tích')
    async def health():
        """
        Trả trạng thái tiến trình và cấu hình scheduler. Không refresh snapshot và không kiểm tra
        kết nối PostgreSQL đầy đủ.
        """
        return {
            "status": "ok", "service": settings.service_name,
            "scheduler_enabled": settings.scheduler_enabled,
            "job_interval_seconds": settings.job_interval_seconds,
            "storage": "postgresql",
        }

    @app.get("/coverage", tags=["results"], summary='Xem khoảng ngày dữ liệu chuyến bay')
    async def coverage():
        """
        Đọc ngày chuyến bay đầu tiên và cuối cùng từ flight_data.flights. Hai mốc có thể null khi
        chưa có dữ liệu; không đảm bảo mọi ngày giữa hai mốc đều có quan sát.
        """
        async with await active.connect() as db:
            return await (await db.execute("""
                SELECT min(flight_date) AS first_date, max(flight_date) AS last_date
                FROM flight_data.flights
            """)).fetchone()

    @app.get("/dataset", tags=["results"], summary='Xem số mẫu theo nguồn dữ liệu')
    async def dataset():
        """
        Thống kê số chuyến, ngày đầu/cuối và số mẫu đủ các trường đầu vào cơ bản để train, nhóm theo
        nguồn trong flight_data.model_flights. Nếu chưa có bảng này, thống kê từ ingested_flights.
        training_samples không phải số mẫu thực tế của một lần train model.
        """
        async with await active.connect() as db:
            has_tbl = await db.execute("SELECT to_regclass('flight_data.model_flights') AS tbl")
            row = await has_tbl.fetchone()
            if row and row["tbl"]:
                rows = await db.execute("""
                    SELECT source, count(*) AS flights, min(flight_date) AS first_date,
                           max(flight_date) AS last_date,
                           count(*) FILTER (
                               WHERE delay_minutes IS NOT NULL AND scheduled_at IS NOT NULL
                                 AND distance > 0 AND crs_elapsed_time > 0
                           ) AS training_samples
                    FROM flight_data.model_flights
                    GROUP BY source ORDER BY source
                """)
                return {"sources": await rows.fetchall()}
            rows = await db.execute("""
                SELECT 'airlabs' AS source, count(*) AS flights, min(fl_date) AS first_date,
                       max(fl_date) AS last_date,
                       count(*) FILTER (
                           WHERE delay_minutes IS NOT NULL
                             AND distance > 0 AND crs_elapsed_time > 0
                       ) AS training_samples
                FROM ingested_flights
            """)
            return {"sources": await rows.fetchall()}

    @app.get("/results", response_model=Results, tags=["results"], summary='Xem tổng quan snapshot phân tích')
    @app.get("/summary", response_model=Results, tags=["results"], summary='Xem tổng quan snapshot phân tích')
    async def results(window: Annotated[DateWindow, Query()]):
        """
        Đọc metadata của snapshot đã tính: độ sẵn sàng, số chuyến, thời điểm cập nhật và thống kê
        trễ đến quan sát được. /results và /summary tương đương. Không tính lại biểu đồ; nếu chưa có
        snapshot, ready=false. Muốn cập nhật dùng POST /run. Khoảng ngày phải gửi đủ date_from và
        date_to, lấy ngày đầu và loại trừ ngày cuối, dài 1–1096 ngày; bỏ cả hai để đọc snapshot mặc
        định. Snapshot đúng khoảng chưa được tính sẽ trả dữ liệu rỗng/chưa sẵn sàng.
        """
        snapshot = await active.snapshot(*window.bounds())
        metadata = summary(snapshot)
        return Results(service=settings.service_name, ready=metadata["ready"], updated_at=metadata.get("updated_at"),
                       output=PipelineOutput(metadata=metadata))

    async def snapshot_chart(key, query):
        snapshot = await active.snapshot(*query.bounds())
        period = query.period_start.isoformat() if query.period_start else None
        rows = [row for row in snapshot["payload"][key] if row["grain"] == query.grain
                and (period is None or row["period_start"] == period)] if snapshot else []
        return query.response(query.slice(rows),
                              grain=query.grain, summary=summary(snapshot))

    @app.get("/line", tags=["charts"], summary='Xem chuỗi thời gian số chuyến bay')
    async def line(query: Annotated[Chart, Query()]):
        """
        Đọc series trong snapshot theo grain=day/week/month, có phân trang. period_start lọc đúng
        mốc bắt đầu kỳ. Không tính lại snapshot. Khoảng ngày phải gửi đủ date_from và date_to, lấy
        ngày đầu và loại trừ ngày cuối, dài 1–1096 ngày; bỏ cả hai để đọc snapshot mặc định.
        Snapshot đúng khoảng chưa được tính sẽ trả dữ liệu rỗng/chưa sẵn sàng.
        """
        return await snapshot_chart("series", query)

    @app.get("/histogram", tags=["charts"], summary='Xem phân bố thời lượng bay theo kỳ')
    async def histogram(query: Annotated[Chart, Query()]):
        """
        Đọc phân bố thời lượng lịch bay theo các khoảng 30 phút (bin_start_min/bin_end_min) đã tổng
        hợp trong snapshot theo grain=day/week/month và period_start tùy chọn, có phân trang. Đây là
        dữ liệu đã lưu; dùng POST /run để refresh. Khoảng ngày phải gửi đủ date_from và date_to, lấy
        ngày đầu và loại trừ ngày cuối, dài 1–1096 ngày; bỏ cả hai để đọc snapshot mặc định.
        Snapshot đúng khoảng chưa được tính sẽ trả dữ liệu rỗng/chưa sẵn sàng.
        """
        return await snapshot_chart("histogram", query)

    @app.get("/scatter", tags=["charts"], summary='Xem điểm thời lượng và khoảng cách chuyến bay')
    async def scatter(query: Annotated[Chart, Query()]):
        """
        Đọc các điểm chuyến bay có thời lượng lịch bay, gồm ngày/giờ khởi hành, thời lượng và khoảng
        cách khi có. grain xác định mốc ngày/tuần/tháng dùng để lọc period_start; mỗi điểm vẫn là
        một chuyến bay, không phải giá trị trung bình theo kỳ. Khoảng ngày phải gửi đủ date_from và
        date_to, lấy ngày đầu và loại trừ ngày cuối, dài 1–1096 ngày; bỏ cả hai để đọc snapshot mặc
        định. Snapshot đúng khoảng chưa được tính sẽ trả dữ liệu rỗng/chưa sẵn sàng.
        """
        snapshot = await active.snapshot(*query.bounds())
        metadata = summary(snapshot)
        period = query.period_start.isoformat() if query.period_start else None
        key = "date" if query.grain == "day" else query.grain
        rows = [{**row, "period_start": row[key]} for row in snapshot["payload"]["scatter"]
                if period is None or row[key] == period] if snapshot else []
        return query.response(query.slice(rows), grain=query.grain, summary=metadata)

    async def component(query, field):
        snapshot = await active.snapshot(*query.bounds())
        saved = snapshot["payload"][field] if snapshot else {}
        grain = saved.get("auto_grain", "week") if query.grain == "auto" else query.grain
        component = saved.get(grain, {"items": [], "ready": False, "seasonal_period": None})
        response = query.response(query.slice(component["items"]), grain=grain, ready=component["ready"],
                                  seasonal_period=component["seasonal_period"], summary=summary(snapshot))
        if field == "seasonality":
            series = snapshot["payload"]["series"] if snapshot else []
            response["observed_periods"] = sum(row["grain"] == grain and row["flight_count"] > 0 for row in series)
            response["minimum_periods"] = 24 if grain == "month" else 8
            if not component["ready"]:
                response["hourly_profile"] = saved.get("hourly_profile", [])
        return response

    @app.get("/trend", tags=["charts"], summary='Xem thành phần xu hướng số chuyến')
    async def trend(query: Annotated[Component, Query()]):
        """
        Đọc trend đã phân rã từ chuỗi số chuyến trong snapshot. grain=auto chọn độ hạt dựa trên độ
        dài dữ liệu; có thể trả day khi dữ liệu tuần chưa đủ. ready=false khi chưa đủ điểm để tính
        xu hướng. Khoảng ngày phải gửi đủ date_from và date_to, lấy ngày đầu và loại trừ ngày cuối,
        dài 1–1096 ngày; bỏ cả hai để đọc snapshot mặc định. Snapshot đúng khoảng chưa được tính sẽ
        trả dữ liệu rỗng/chưa sẵn sàng.
        """
        return await component(query, "trend")

    @app.get("/seasonality", tags=["charts"], summary='Xem thành phần mùa vụ số chuyến')
    async def seasonality(query: Annotated[Component, Query()]):
        """
        Đọc thành phần mùa vụ theo tuần/tháng; auto chọn theo độ dài dữ liệu. Trả observed_periods,
        minimum_periods và seasonal_period để đánh giá độ phủ. Khi chưa đủ dữ liệu, ready=false và
        có thể kèm hourly_profile để tham khảo; hourly_profile không chứng minh mùa vụ. Khoảng ngày
        phải gửi đủ date_from và date_to, lấy ngày đầu và loại trừ ngày cuối, dài 1–1096 ngày; bỏ cả
        hai để đọc snapshot mặc định. Snapshot đúng khoảng chưa được tính sẽ trả dữ liệu rỗng/chưa
        sẵn sàng.
        """
        return await component(query, "seasonality")

    @app.get("/correlation", tags=["charts"], summary='Xem ma trận tương quan lịch bay')
    async def correlation(window: Annotated[DateWindow, Query()]):
        """
        Đọc ma trận tương quan Pearson giữa khoảng cách, thời lượng lịch bay và giờ khởi hành trong
        snapshot; samples cho biết số mẫu mỗi cặp. Giá trị có thể null khi thiếu dữ liệu hoặc không
        có biến thiên. Không diễn giải thành quan hệ nhân quả. Khoảng ngày phải gửi đủ date_from và
        date_to, lấy ngày đầu và loại trừ ngày cuối, dài 1–1096 ngày; bỏ cả hai để đọc snapshot mặc
        định. Snapshot đúng khoảng chưa được tính sẽ trả dữ liệu rỗng/chưa sẵn sàng.
        """
        snapshot = await active.snapshot(*window.bounds())
        if not summary(snapshot)["ready"]:
            return {"ready": False, "variables": [], "matrix": [], "samples": []}
        return {"ready": True, **snapshot["payload"]["correlation"], "summary": summary(snapshot)}

    @app.get("/forecast", tags=["forecast"], summary='Đọc dự báo lưu lượng đã lưu')
    async def saved_forecast():
        """
        Đọc dự báo số chuyến khởi hành ngày mai trong phạm vi sân bay/múi giờ cấu hình. Không gọi
        Gemini; nếu chưa có snapshot phù hợp, trả ready=false cùng số ngày đã quan sát và số ngày
        yêu cầu. Trong chế độ snapshot-only, đọc dự báo gần nhất đã lưu. Đây là dự báo trên mẫu lịch
        bay đã thu thập, không phải toàn bộ lưu lượng sân bay.
        """
        return await forecast(active)

    @app.post("/forecast", tags=["forecast"], summary='Tạo hoặc lấy dự báo lưu lượng bằng Gemini')
    async def generate_forecast():
        """
        Nếu đã có snapshot phù hợp thì trả lại; nếu chưa có, tổng hợp mẫu lịch bay của các ngày đã
        qua trong 28 ngày gần nhất, gọi Gemini và lưu dự báo ngày mai. Có thể tiêu quota Gemini. Trả
        409 khi thiếu ngày quan sát hoặc đang ở chế độ snapshot-only; 503 khi thiếu key hoặc bị giới
        hạn; 502 khi nhà cung cấp lỗi. Dự báo dưới 5 ngày quan sát được đánh dấu provisional.
        """
        return await forecast(active, generate=True)

    @app.get("/classification", tags=["forecast"], summary='Đọc phân loại lưu lượng cao hoặc thấp')
    async def classification():
        """
        Đọc dự báo đã lưu và đưa classification (high/low), threshold, observed_days và provisional
        ra cấp ngoài khi ready=true. Ngưỡng là trung vị số chuyến trong lịch sử dùng để dự báo.
        Không gọi Gemini và không phải phân loại nguy cơ trễ chuyến.
        """
        result = await forecast(active)
        if result["ready"]:
            payload = result.pop("payload")
            result.update(classification=payload["classification"], threshold=payload["classification_threshold"],
                          observed_days=payload["observed_days"], provisional=payload["provisional"])
        return result

    @app.get("/jobs/latest", response_model=Job | None, tags=["operations"], summary='Xem job gần nhất')
    async def latest_job():
        """
        Trả job gần nhất trong tiến trình hiện tại: trạng thái, thời điểm bắt đầu/kết thúc và lỗi
        nếu có. Trả null khi chưa chạy job; lịch sử này không tồn tại qua lần khởi động lại.
        """
        return app.state.runner.latest

    @app.post("/run", response_model=Job, tags=["operations"], summary='Tính lại và lưu snapshot phân tích')
    async def run(window: DateWindow | None = None):
        """
        Chạy tổng hợp PostgreSQL và tính series, histogram, scatter, tương quan, xu hướng/mùa vụ từ
        dữ liệu chuyến bay đã lưu. Ghi snapshot nhất quán cho khoảng ngày yêu cầu; không gọi
        AirLabs/OpenWeather/Gemini. Body có thể bỏ trống để dùng phạm vi mặc định tối đa 1096 ngày.
        Trả job sau khi hoàn tất; 409 khi job đã chạy và 500 khi pipeline lỗi. Dùng cùng khoảng ngày
        khi đọc lại biểu đồ.
        """
        bounds = window.bounds() if window else (None, None)
        try:
            return await app.state.runner.run_once(date_from=bounds[0], date_to=bounds[1])
        except JobAlreadyRunning as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except NotImplementedError as exc:
            raise HTTPException(
                status_code=501,
                detail=app.state.runner.latest.model_dump(mode="json"),
            ) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail="Pipeline failed; see service logs.") from exc

    return app


app = create_app()
