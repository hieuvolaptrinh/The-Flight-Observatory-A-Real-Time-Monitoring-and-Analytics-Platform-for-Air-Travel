import asyncio
from contextlib import asynccontextmanager, suppress
import logging
from typing import Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware

from app.api_response import configure_api
from app.config import Settings
from app.jobs import JobAlreadyRunning, JobRunner
from app.pipeline import Pipeline
from app.schemas import Job, Results
from app.train import train_and_save_model

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


def create_app(settings: Settings | None = None, pipeline: Pipeline | None = None) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        active_pipeline = pipeline if pipeline is not None else Pipeline(settings=settings)
        runner = JobRunner(settings.service_name, active_pipeline)
        app.state.runner = runner
        task = (
            asyncio.create_task(
                runner.schedule(settings.job_interval_seconds, run_on_startup=settings.run_on_startup)
            )
            if settings.scheduler_enabled else None
        )
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

    app = FastAPI(
        title="Flight Clustering Service",
        description='Phân nhóm sân bay và tuyến bay bằng KMeans, StandardScaler và PCA. Đọc kết quả đã lưu từ DB; /run thực hiện phân cụm, /train huấn luyện lại artifact model.',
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

    @app.get("/health", tags=["operations"], summary='Kiểm tra service phân cụm')
    async def health():
        """
        Trả trạng thái tiến trình, cấu hình scheduler, loại storage và đường dẫn model. Không thực
        hiện phân cụm và không xác nhận model đã sẵn sàng.
        """
        runner: JobRunner = app.state.runner
        return {
            "status": "ok",
            "service": settings.service_name,
            "scheduler_enabled": settings.scheduler_enabled,
            "job_interval_seconds": settings.job_interval_seconds,
            "storage": runner.pipeline.repository.storage_type,
            "model_path": settings.model_path,
        }

    @app.get("/results", response_model=Results, tags=["results"], summary='Xem kết quả phân cụm đã lưu')
    @app.get("/clusters", response_model=Results, tags=["results"], summary='Xem kết quả phân cụm đã lưu')
    async def results(
        entity_type: Literal["airport", "route"] = Query(
            default="airport",
            description="Select clustered entities: 'airport' (default) or 'route'",
        ),
        cluster_id: int | None = Query(
            default=None,
            ge=0,
            le=9,
            description="Lọc theo cluster_id từ kết quả đã lưu; bỏ trống để xem mọi cụm. Mã cụm phụ thuộc model, tham số nhận 0..9.",
        ),
    ):
        """
        Đọc lần phân cụm gần nhất từ DB. entity_type=airport xem sân bay; route xem tuyến bay.
        cluster_id lọc mã cụm trong lần chạy. Kết quả gồm các thực thể và metadata như centroid,
        radar và chất lượng model khi có. /results và /clusters tương đương; không chạy lại model.
        """
        runner: JobRunner = app.state.runner
        return await asyncio.to_thread(runner.get_results, entity_type=entity_type, cluster_id=cluster_id)

    @app.delete("/clusters", tags=["operations"], summary='Xóa toàn bộ kết quả phân cụm')
    async def clear_clusters():
        """
        THAO TÁC XÓA: xóa các phân công cụm, centroid và lịch sử lần phân cụm khỏi DB. Không xóa
        artifact model. Có thể tạo lại kết quả bằng POST /run khi dữ liệu và model sẵn sàng.
        """
        runner: JobRunner = app.state.runner
        deleted = await asyncio.to_thread(runner.pipeline.repository.clear_all)
        return {"status": "cleared", "deleted_records": deleted}

    @app.post("/train", tags=["operations"], summary='Huấn luyện và lưu lại model phân cụm')
    async def train_model():
        """
        Huấn luyện KMeans cùng StandardScaler/PCA từ dữ liệu nguồn theo cấu hình và ghi artifact
        model ra đĩa. Trả phiên bản, số cụm, silhouette score và thời điểm train. Cần đủ dữ liệu hợp
        lệ; thao tác có thể tốn thời gian. Gọi POST /run sau đó để cập nhật kết quả phân cụm trong
        DB.
        """
        bundle = await asyncio.to_thread(train_and_save_model, settings)
        return {
            "status": "trained",
            "model_version": bundle["model_version"],
            "n_clusters": bundle["n_clusters"],
            "silhouette_score": bundle["silhouette_score"],
            "training_airports_count": bundle["training_airports_count"],
            "trained_at": bundle["trained_at"],
        }

    @app.get("/jobs/latest", response_model=Job | None, tags=["operations"], summary='Xem job gần nhất')
    async def latest_job():
        """
        Trả job gần nhất trong tiến trình hiện tại: trạng thái, thời điểm bắt đầu/kết thúc và lỗi
        nếu có. Trả null khi chưa chạy job; lịch sử này không tồn tại qua lần khởi động lại.
        """
        return app.state.runner.latest

    @app.post("/run", response_model=Job, tags=["operations"], summary='Chạy phân cụm và lưu kết quả')
    async def run():
        """
        Chạy KMeans/PCA để gán cụm sân bay và tuyến, tính centroid/radar cùng trọng số thành viên
        rồi lưu kết quả DB. Chế độ live cần artifact model có sẵn; không tự train. Trả job sau khi
        hoàn tất; đọc /clusters để xem kết quả và lý do chưa sẵn sàng như model_missing hoặc
        insufficient_airports. Trả 409 khi job đã chạy, 500 khi pipeline lỗi.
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
