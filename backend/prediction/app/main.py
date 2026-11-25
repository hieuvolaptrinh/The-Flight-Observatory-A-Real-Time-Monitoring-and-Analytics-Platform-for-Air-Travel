import asyncio
from contextlib import asynccontextmanager, suppress
import logging

from fastapi import FastAPI, HTTPException

from fastapi.middleware.cors import CORSMiddleware

from app.api_response import configure_api
from app.config import Settings
from app.jobs import JobAlreadyRunning, JobRunner
from app.pipeline import Pipeline
from app.repository import PredictionRepository
from app.schemas import Job, Results

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


def create_app(settings: Settings | None = None, pipeline: Pipeline | None = None) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        active_pipeline = pipeline if pipeline is not None else Pipeline(settings=settings)
        database_url = settings.database_url
        repository = PredictionRepository(database_url) if database_url.startswith(("postgresql://", "postgres://")) else None
        if repository is not None:
            await asyncio.to_thread(repository.migrate)
        runner = JobRunner(settings.service_name, active_pipeline, repository)
        app.state.runner = runner

        task = asyncio.create_task(runner.schedule(settings.job_interval_seconds, settings.run_on_startup,
                                                   repeat=settings.scheduler_enabled))
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    app = FastAPI(
        title="Flight Delay Prediction & Classification Service",
        description='Dự đoán số phút trễ và xác suất rủi ro bằng model đã huấn luyện. Đọc snapshot suy luận đã lưu; /run dùng dữ liệu lịch bay và thời tiết theo cấu hình artifact, không tự huấn luyện.',
        version="1.0.0",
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

    @app.get("/health", tags=["operations"], summary='Kiểm tra service dự đoán')
    async def health():
        """
        Trả trạng thái tiến trình, scheduler và storage của kết quả (PostgreSQL hoặc bộ nhớ). Không
        chạy suy luận và không xác nhận model đã sẵn sàng.
        """
        return {
            "status": "ok", "service": settings.service_name,
            "scheduler_enabled": settings.scheduler_enabled,
            "job_interval_seconds": settings.job_interval_seconds,
            "storage": app.state.runner.storage,
        }

    @app.get("/results", response_model=Results, tags=["results"], summary='Xem snapshot dự đoán trễ chuyến mới nhất')
    @app.get("/predictions", response_model=Results, tags=["results"], summary='Xem snapshot dự đoán trễ chuyến mới nhất')
    async def results():
        """
        Đọc snapshot suy luận gần nhất đã lưu trong PostgreSQL; khi không dùng PostgreSQL, đọc kết
        quả trong bộ nhớ. Gồm dự đoán số phút trễ, xác suất rủi ro và metadata model theo artifact.
        /results và /predictions tương đương; không chạy lại model. ready=false và
        output.metadata.reason giải thích trường hợp chưa có kết quả/model/dữ liệu.
        """
        return await app.state.runner.get_results()

    @app.get("/jobs/latest", response_model=Job | None, tags=["operations"], summary='Xem job gần nhất')
    async def latest_job():
        """
        Trả job gần nhất trong tiến trình hiện tại: trạng thái, thời điểm bắt đầu/kết thúc và lỗi
        nếu có. Trả null khi chưa chạy job; lịch sử này không tồn tại qua lần khởi động lại.
        """
        return app.state.runner.latest

    @app.post("/run", response_model=Job, tags=["operations"], summary='Chạy suy luận dự đoán trễ chuyến')
    async def run():
        """
        Nạp artifact prediction_bundle.joblib và suy luận trên chuyến đủ điều kiện từ dữ liệu đã
        lưu; đầu vào lịch bay hoặc lịch bay/thời tiết phụ thuộc artifact. Không huấn luyện model.
        Khi sẵn sàng, ghi snapshot dự đoán vào PostgreSQL (hoặc bộ nhớ khi không cấu hình
        PostgreSQL). Trả job khi hoàn tất; đọc /predictions để xem kết quả. Job completed vẫn có thể
        chưa có kết quả nếu thiếu model hoặc đầu vào. Trả 409 khi job đã chạy, 500 khi pipeline lỗi.
        """
        try:
            return await app.state.runner.run_once()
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
