import asyncio
from datetime import datetime, timezone
import logging
from uuid import uuid4

from app.pipeline import Pipeline
from app.schemas import Job, PipelineOutput, Results

logger = logging.getLogger(__name__)


class JobAlreadyRunning(Exception):
    pass


class JobRunner:
    """One runner per process; run exactly one Uvicorn worker per service."""

    def __init__(self, service: str, pipeline: Pipeline, *, scheduler_enabled: bool = True):
        self.service = service
        self.pipeline = pipeline
        self.latest: Job | None = None
        self.next_scheduled_run: float | None = None
        self.scheduler_enabled = scheduler_enabled
        self._schedule_changed = asyncio.Event()
        self._schedule_lock = asyncio.Lock()
        self._lock = asyncio.Lock()

    async def set_scheduler_enabled(self, enabled: bool) -> None:
        async with self._schedule_lock:
            await asyncio.to_thread(self.pipeline.providers.store.set_scheduler_enabled, enabled)
            if self.scheduler_enabled != enabled:
                self.scheduler_enabled = enabled
                self.next_scheduled_run = None
                self._schedule_changed.set()

    async def wait_for_next_run(self, interval_seconds: float) -> bool:
        self.next_scheduled_run = asyncio.get_running_loop().time() + interval_seconds
        try:
            await asyncio.wait_for(self._schedule_changed.wait(), interval_seconds)
            return True
        except TimeoutError:
            return False
        finally:
            self.next_scheduled_run = None

    def get_results(
        self,
        origin: str | None = None,
        dest: str | None = None,
        carrier: str | None = None,
        status: str | None = None,
        search: str | None = None,
        sort: str | None = "time",
        limit: int = 200,
        offset: int = 0,
        source: str = "all",
        cluster_id: int | None = None,
        include_overview: bool = False,
        hourly_days: int = 1,
    ) -> Results:
        queried = self.pipeline.repository.query_flights(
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
            include_overview=include_overview,
            hourly_days=hourly_days,
        )
        return Results(
            service=self.service,
            storage=self.pipeline.repository.storage_type,
            ready=queried["ready"],
            updated_at=queried["updated_at"],
            output=PipelineOutput(
                items=queried["items"],
                metadata=queried["metadata"],
            ),
        )

    @property
    def results(self) -> Results:
        return self.get_results()

    async def run_once(self, trigger: str = "manual") -> Job:
        if self._lock.locked():
            raise JobAlreadyRunning("A job is already running.")
        async with self._lock:
            job = Job(
                id=str(uuid4()), service=self.service, trigger=trigger,
                status="running", started_at=datetime.now(timezone.utc),
            )
            self.latest = job
            logger.info("Job started: service=%s id=%s trigger=%s", self.service, job.id, trigger)
            try:
                await self.pipeline.run()
                job.status = "completed"
            except NotImplementedError as exc:
                job.status = "not_implemented"
                job.error = "Pipeline is not implemented."
                raise
            except Exception as exc:
                job.status = "failed"
                job.error = "Pipeline failed; see service logs."
                logger.exception("Job failed: service=%s id=%s", self.service, job.id)
                raise
            finally:
                job.finished_at = datetime.now(timezone.utc)
                logger.info("Job finished: service=%s id=%s status=%s", self.service, job.id, job.status)
            return job

    async def schedule(self, interval_seconds: float, run_on_startup: bool = True) -> None:
        delay = 0 if run_on_startup else interval_seconds
        loop = asyncio.get_running_loop()
        while True:
            self._schedule_changed.clear()
            if not self.scheduler_enabled:
                await self._schedule_changed.wait()
                delay = 0
                continue
            if delay > 0 and await self.wait_for_next_run(delay):
                delay = 0
                continue
            async with self._schedule_lock:
                if not self.scheduler_enabled:
                    continue
                started_at = loop.time()
                try:
                    delay = await asyncio.to_thread(self.pipeline.providers.store.reserve_poll, interval_seconds)
                except Exception:
                    logger.exception("Could not reserve scheduled provider poll: service=%s", self.service)
                    delay = interval_seconds
                    continue
            if delay > 0:
                continue
            try:
                await self.run_once(trigger="schedule")
            except JobAlreadyRunning:
                logger.info("Scheduled run skipped: service=%s is busy", self.service)
            except NotImplementedError:
                logger.warning("Pipeline is not implemented: service=%s", self.service)
            except Exception:
                pass
            delay = max(0, interval_seconds - (loop.time() - started_at))
