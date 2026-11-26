"""AirLabs schedules + cached OpenWeather. No CSV or simulator fallback."""
import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone, timedelta
import hashlib
from itertools import count
import json
import logging
import math
import re
from urllib.parse import parse_qs, urlparse
from zoneinfo import ZoneInfo

import httpx

from app.live_store import LiveStore, quota_period

# HTTPX's INFO request log includes query strings containing provider keys.
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

AIRLABS_QUOTA_ERRORS = {"minute_limit_exceeded", "hour_limit_exceeded", "month_limit_exceeded"}


class ProviderError(RuntimeError):
    """Only sanitized provider identifiers/codes may appear in this exception."""


@dataclass
class Account:
    name: str
    key: str = field(repr=False)
    airports: tuple[str, ...] = ()
    quota_group: str = "default"
    budget: int = 800
    reset_day: int = 1


def accounts_from_settings(settings):
    airports = tuple(code.strip().upper() for code in settings.airlabs_airports.split(",") if code.strip())
    secret = settings.airlabs_accounts.get_secret_value().strip()
    try:
        entries = json.loads(secret) if secret else [{
            "name": "default", "key": settings.airlabs_api_key.get_secret_value(),
            "airports": airports, "budget": settings.airlabs_monthly_budget,
            "reset_day": settings.airlabs_reset_day,
        }]
        result, assigned, groups, names = [], set(), {}, set()
        for entry in entries:
            name = entry["name"]
            group = entry.get("quota_group", name)
            codes = tuple(str(c).strip().upper() for c in entry.get("airports", airports))
            budget, day = int(entry.get("budget", 800)), int(entry.get("reset_day", 1))
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", name) or name in names:
                raise ValueError()
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", group) or not 1 <= day <= 28 or budget < 1:
                raise ValueError()
            if len(codes) != len(set(codes)) or any(not re.fullmatch(r"[A-Z]{3}", c) or c in assigned for c in codes):
                raise ValueError()
            if group in groups and groups[group] != (budget, day):
                raise ValueError()
            groups[group] = (budget, day)
            names.add(name)
            assigned.update(codes)
            result.append(Account(name, str(entry["key"]).strip(), codes, group, budget, day))
        return result
    except (ValueError, TypeError, KeyError, AttributeError):
        raise ValueError("Invalid AIRLABS_ACCOUNTS: use unique account names/airports and consistent quota-group budgets/reset days") from None


def number(value):
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (TypeError, ValueError):
        return None


def timestamp(raw, prefix, airport):
    epoch = number(raw.get(prefix + "_ts"))
    if epoch is not None:
        return datetime.fromtimestamp(epoch, timezone.utc)
    if raw.get(prefix + "_utc"):
        return datetime.fromisoformat(raw[prefix + "_utc"]).replace(tzinfo=timezone.utc)
    if raw.get(prefix) and airport.get("timezone"):
        return datetime.fromisoformat(raw[prefix]).replace(tzinfo=ZoneInfo(airport["timezone"])).astimezone(timezone.utc)
    return None


def distance_miles(origin, dest):
    coords = [number(a.get(k)) for a in (origin, dest) for k in ("lat", "lng")]
    if any(v is None for v in coords):
        return None
    lat1, lon1, lat2, lon2 = map(math.radians, coords)
    term = math.sin((lat2-lat1)/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin((lon2-lon1)/2)**2
    return round(3958.7613 * 2 * math.asin(min(1, math.sqrt(term))), 1)


def normalize_schedule(raw, origin, destination, fetched_at):
    """Map schedules without inventing observed outcomes or weather."""
    dep, arr = raw.get("dep_iata"), raw.get("arr_iata")
    carrier, flight = raw.get("airline_iata"), str(raw.get("flight_number") or "")
    if not all((dep, arr, carrier, flight, raw.get("dep_time"))) or not flight.isdigit():
        return None
    # Prefer the operating flight identity on a codeshare, when supplied.
    carrier = raw.get("cs_airline_iata") or carrier
    flight = str(raw.get("cs_flight_number") or flight)
    if not flight.isdigit():
        return None
    local_dep = datetime.fromisoformat(raw["dep_time"])
    local_arr = datetime.fromisoformat(raw["arr_time"]) if raw.get("arr_time") else None
    dep_utc, arr_utc = timestamp(raw, "dep_time", origin), timestamp(raw, "arr_time", destination)
    elapsed = (arr_utc-dep_utc).total_seconds()/60 if dep_utc and arr_utc else None
    if elapsed is not None and elapsed < 0:
        elapsed = None
    actual_delays = {}
    for side, airport, scheduled in (("dep", origin, dep_utc), ("arr", destination, arr_utc)):
        actual = timestamp(raw, side + "_actual", airport)
        actual_delays[side] = round((actual-scheduled).total_seconds()/60, 1) if actual and scheduled else None
    status = str(raw.get("status") or "unknown")
    if status in ("cancelled", "diverted"):
        delay, kind = None, "unknown"
    elif actual_delays["arr"] is not None or actual_delays["dep"] is not None:
        delay = actual_delays["arr"] if actual_delays["arr"] is not None else actual_delays["dep"]
        kind = "observed_arrival" if actual_delays["arr"] is not None else "observed_departure"
    else:
        estimates = [number(raw.get(k)) for k in ("arr_delayed", "dep_delayed")]
        delay = next((v for v in estimates if v is not None), None)
        kind = "estimated" if delay is not None else "unknown"
    key = f"airlabs:{local_dep.date()}:{carrier}:{flight}:{dep}:{arr}:{local_dep:%H%M}"
    return {
        "FLIGHT_KEY": key, "FL_DATE": local_dep.date().isoformat(), "DAY_OF_WEEK": local_dep.isoweekday(),
        "OP_UNIQUE_CARRIER": carrier, "OP_CARRIER_FL_NUM": flight, "ORIGIN": dep, "DEST": arr,
        "CRS_DEP_TIME": local_dep.strftime("%H:%M"), "CRS_ARR_TIME": local_arr.strftime("%H:%M") if local_arr else None,
        "DISTANCE": distance_miles(origin, destination), "CRS_ELAPSED_TIME": elapsed,
        "TAIL_NUM": raw.get("reg_number"), "DELAY_MINUTES": delay, "_live": True,
        "_details": {
            "source": "airlabs", "flight_status": status, "delay_kind": kind,
            "dep_delay_min": actual_delays["dep"], "arr_delay_min": actual_delays["arr"],
            "scheduled_dep_utc": dep_utc.isoformat() if dep_utc else None,
            "scheduled_arr_utc": arr_utc.isoformat() if arr_utc else None,
            "distance_source": "great_circle_estimate", "fetched_at": fetched_at, "raw": raw,
        },
    }


def normalize_weather(raw, fetched_at):
    main, wind = raw.get("main", {}), raw.get("wind", {})
    speed, gust, visibility = number(wind.get("speed")), number(wind.get("gust")), number(raw.get("visibility"))
    observed = number(raw.get("dt"))
    if observed is None:
        raise ProviderError("openweather: missing observation time")
    return {
        "observed_at": datetime.fromtimestamp(observed, timezone.utc).isoformat(), "fetched_at": fetched_at,
        "temperature_c": number(main.get("temp")), "pressure_hpa": number(main.get("pressure")),
        "wind_speed_kmh": round(speed*3.6, 2) if speed is not None else None,
        "wind_gust_kmh": round(gust*3.6, 2) if gust is not None else None,
        "visibility_km": visibility/1000 if visibility is not None else None,
        "precipitation_mm": (number(raw.get("rain", {}).get("1h")) or 0) + (number(raw.get("snow", {}).get("1h")) or 0),
        "precipitation_period_hours": 1, "source": "openweather", "raw": raw,
    }


def normalize_weather_forecast(raw, fetched_at):
    """Normalize OpenWeather 5-day/3-hour forecast list into compact per-slot weather records."""
    entries = []
    for item in raw.get("list") or []:
        if not isinstance(item, dict):
            continue
        dt_val = number(item.get("dt"))
        if dt_val is None:
            continue
        main, wind = item.get("main", {}), item.get("wind", {})
        speed, gust, visibility = number(wind.get("speed")), number(wind.get("gust")), number(item.get("visibility"))
        rain_3h = number(item.get("rain", {}).get("3h")) or 0.0
        snow_3h = number(item.get("snow", {}).get("3h")) or 0.0
        entries.append({
            "forecast_at": datetime.fromtimestamp(dt_val, timezone.utc).isoformat(),
            "temperature_c": number(main.get("temp")),
            "pressure_hpa": number(main.get("pressure")),
            "wind_speed_kmh": round(speed * 3.6, 2) if speed is not None else None,
            "wind_gust_kmh": round(gust * 3.6, 2) if gust is not None else None,
            "visibility_km": visibility / 1000 if visibility is not None else None,
            "precipitation_mm": round((rain_3h + snow_3h) / 3.0, 2),
        })
    return {"fetched_at": fetched_at, "source": "openweather_forecast", "entries": entries}


def normalize_oag_flight(raw, fetched_at):
    """Map an OAG Flight Info v2 flight-instance row into the standard ingestion record."""
    if not isinstance(raw, dict):
        return None
    carrier_obj = raw.get("carrier") if isinstance(raw.get("carrier"), dict) else {}
    dep_obj = raw.get("departure") if isinstance(raw.get("departure"), dict) else {}
    arr_obj = raw.get("arrival") if isinstance(raw.get("arrival"), dict) else {}
    carrier = carrier_obj.get("iata")
    flight = str(raw.get("flightNumber") or "").strip()
    dep = (dep_obj.get("airport") or {}).get("iata") if isinstance(dep_obj.get("airport"), dict) else None
    arr = (arr_obj.get("airport") or {}).get("iata") if isinstance(arr_obj.get("airport"), dict) else None
    dep_date_local = (dep_obj.get("date") or {}).get("local") if isinstance(dep_obj.get("date"), dict) else None
    dep_time_local = (dep_obj.get("time") or {}).get("local") if isinstance(dep_obj.get("time"), dict) else None
    if not all((dep, arr, carrier, flight, dep_date_local, dep_time_local)) or not flight.isdigit():
        return None

    local_dep = datetime.fromisoformat(f"{dep_date_local}T{dep_time_local}")
    arr_date_local = (arr_obj.get("date") or {}).get("local") if isinstance(arr_obj.get("date"), dict) else None
    arr_time_local = (arr_obj.get("time") or {}).get("local") if isinstance(arr_obj.get("time"), dict) else None
    local_arr = datetime.fromisoformat(f"{arr_date_local}T{arr_time_local}") if (arr_date_local and arr_time_local) else None

    dep_date_utc = (dep_obj.get("date") or {}).get("utc") if isinstance(dep_obj.get("date"), dict) else None
    dep_time_utc = (dep_obj.get("time") or {}).get("utc") if isinstance(dep_obj.get("time"), dict) else None
    dep_utc = datetime.fromisoformat(f"{dep_date_utc}T{dep_time_utc}").replace(tzinfo=timezone.utc) if (dep_date_utc and dep_time_utc) else None

    arr_date_utc = (arr_obj.get("date") or {}).get("utc") if isinstance(arr_obj.get("date"), dict) else None
    arr_time_utc = (arr_obj.get("time") or {}).get("utc") if isinstance(arr_obj.get("time"), dict) else None
    arr_utc = datetime.fromisoformat(f"{arr_date_utc}T{arr_time_utc}").replace(tzinfo=timezone.utc) if (arr_date_utc and arr_time_utc) else None

    elapsed = number(raw.get("elapsedTime"))
    if elapsed is None and dep_utc and arr_utc:
        diff = (arr_utc - dep_utc).total_seconds() / 60
        elapsed = round(diff, 1) if diff >= 0 else None
    dist_obj = raw.get("distance") if isinstance(raw.get("distance"), dict) else {}
    dist = number(dist_obj.get("greatCircleMiles"))
    status = str(raw.get("flightType") or "scheduled").lower()
    key = f"oag:{local_dep.date()}:{carrier}:{flight}:{dep}:{arr}:{local_dep:%H%M}"
    return {
        "FLIGHT_KEY": key,
        "FL_DATE": local_dep.date().isoformat(),
        "DAY_OF_WEEK": local_dep.isoweekday(),
        "OP_UNIQUE_CARRIER": carrier,
        "OP_CARRIER_FL_NUM": flight,
        "ORIGIN": dep,
        "DEST": arr,
        "CRS_DEP_TIME": local_dep.strftime("%H:%M"),
        "CRS_ARR_TIME": local_arr.strftime("%H:%M") if local_arr else None,
        "DISTANCE": round(dist, 1) if dist is not None else None,
        "CRS_ELAPSED_TIME": elapsed,
        "TAIL_NUM": None,
        "DELAY_MINUTES": None,
        "_live": True,
        "_details": {
            "source": "oag",
            "flight_status": status,
            "delay_kind": "unknown",
            "dep_delay_min": None,
            "arr_delay_min": None,
            "scheduled_dep_utc": dep_utc.isoformat() if dep_utc else None,
            "scheduled_arr_utc": arr_utc.isoformat() if arr_utc else None,
            "distance_source": "oag_great_circle",
            "fetched_at": fetched_at,
            "raw": raw,
        },
    }


class LiveProviders:
    def __init__(self, settings, repository, transport=None, raw_store=None):
        self.settings, self.store = settings, LiveStore(repository)
        from app.raw_store import RawStore
        self.raw_store = raw_store or RawStore(repository.database_url, settings.raw_database_url)
        self.accounts = accounts_from_settings(settings)
        self.transport = transport
        self.last_status = {"state": "waiting", "warnings": []}

    async def request(self, client, provider, endpoint, params, group, budget, reset_day, credential, *,
                      airport_code=None, allow_list=False, headers=None):
        now = datetime.now(timezone.utc)
        credential_id = hashlib.sha256(credential.encode()).hexdigest()[:16]
        enforce_budget = provider != "airlabs" or self.settings.airlabs_enforce_local_budget
        block_key = f"block:{provider}:{group}" if enforce_budget else f"airlabs_credential_block:{credential_id}"
        blocked, _ = await asyncio.to_thread(self.store.cached, block_key)
        if blocked and blocked["until"] > now.timestamp() and (blocked.get("credential") in (None, credential_id)):
            reason = blocked.get("reason", "quota group temporarily paused")
            raise ProviderError(f"{provider}: {reason}")
        if enforce_budget:
            allowed = await asyncio.to_thread(self.store.reserve, f"{provider}:{group}", budget, reset_day)
            if not allowed:
                raise ProviderError(f"{provider}: configured request budget exhausted")
        code, payload, response_id = None, None, None
        try:
            response = await client.get(endpoint, params=params, headers=headers)
        except httpx.HTTPError:
            code = "network_or_response_error"
        else:
            try:
                payload = response.json()
            except ValueError:
                payload = response.text
            # This commit must finish before mapping, validation or unit conversion.
            response_id = await asyncio.to_thread(
                self.raw_store.archive, provider, endpoint,
                {**params, **({"airport_code": airport_code} if airport_code else {})},
                payload, response.status_code, credential=credential,
            )
            error = payload.get("error") if isinstance(payload, dict) else None
            provider_code = str(error.get("code", "provider_error")) if isinstance(error, dict) else "provider_error"
            if provider == "airlabs" and provider_code in AIRLABS_QUOTA_ERRORS:
                code = provider_code
            elif response.status_code >= 400:
                code = str(response.status_code)
            else:
                if isinstance(payload, list) and allow_list:
                    pass
                elif not isinstance(payload, dict):
                    code = "invalid_response"
                elif error:
                    code = provider_code
        if code:
            # Never retain provider error messages or request URLs: they may echo credentials.
            known = {"401", "403", "429", "unknown_api_key", "expired_api_key"} | AIRLABS_QUOTA_ERRORS
            safe = code if code in known else "request_failed"
            seconds = 60 if code == "minute_limit_exceeded" else 3600
            credential_block = code in {"401", "403", "unknown_api_key", "expired_api_key"}
            if credential_block:
                seconds = 86400
            until = now + timedelta(seconds=seconds)
            if enforce_budget and code == "month_limit_exceeded":
                period = datetime.fromisoformat(quota_period(now, reset_day)).replace(tzinfo=timezone.utc)
                until = (period.replace(day=28) + timedelta(days=4)).replace(day=reset_day)
            block = {"until": until.timestamp(), "credential": credential_id if credential_block else None}
            if not enforce_budget or (provider == "airlabs" and safe in AIRLABS_QUOTA_ERRORS | {"429"}):
                block["reason"] = f"{safe} (temporarily paused)"
            await asyncio.to_thread(self.store.cache, block_key, block)
            raise ProviderError(f"{provider}: {safe}")
        return payload, response_id

    async def airlabs(self, client, account, endpoint, params):
        payload, response_id = await self.request(client, "airlabs", f"https://airlabs.co/api/v9/{endpoint}",
            {**params, "api_key": account.key}, account.quota_group, account.budget, account.reset_day, account.key)
        if not isinstance(payload.get("response"), list):
            raise ProviderError("airlabs: response is not a list")
        return payload, response_id

    async def airport(self, client, account, code):
        key = f"airport:{code}"
        cached, epoch = await asyncio.to_thread(self.store.cached, key)
        if cached is not None and datetime.now(timezone.utc).timestamp()-epoch < 30*86400:
            return cached
        payload, _ = await self.airlabs(client, account, "airports", {"iata_code": code})
        row = next((r for r in payload["response"] if r.get("iata_code") == code), {})
        await asyncio.to_thread(self.store.cache, key, row)
        return row

    async def weather(self, client, code, airport):
        if not self.settings.openweather_api_key.get_secret_value() or number(airport.get("lat")) is None or number(airport.get("lng")) is None:
            return
        key = f"weather:{code}"
        cached, epoch = await asyncio.to_thread(self.store.cached, key)
        if cached and datetime.now(timezone.utc).timestamp()-epoch < self.settings.weather_cache_seconds:
            return
        secret = self.settings.openweather_api_key.get_secret_value()
        raw, response_id = await self.request(client, "openweather", "https://api.openweathermap.org/data/2.5/weather",
            {"lat": airport["lat"], "lon": airport["lng"], "units": "metric", "appid": secret},
            "default", self.settings.openweather_monthly_budget, self.settings.openweather_reset_day, secret, airport_code=code)
        normalized = normalize_weather(raw, datetime.now(timezone.utc).isoformat())
        normalized["raw_response_id"] = response_id
        await asyncio.to_thread(self.store.weather, code, normalized)
        await asyncio.to_thread(self.store.cache, key, normalized)

    async def weather_forecast(self, client, code, airport):
        """Fetch and cache OpenWeather 5-day/3-hour forecast (3h TTL) for tomorrow flight predictions."""
        if not self.settings.openweather_api_key.get_secret_value() or number(airport.get("lat")) is None or number(airport.get("lng")) is None:
            return
        key = f"weather_forecast:{code}"
        cached, epoch = await asyncio.to_thread(self.store.cached, key)
        if cached and datetime.now(timezone.utc).timestamp() - epoch < 10800:
            return
        secret = self.settings.openweather_api_key.get_secret_value()
        raw, _ = await self.request(
            client, "openweather", "https://api.openweathermap.org/data/2.5/forecast",
            {"lat": airport["lat"], "lon": airport["lng"], "units": "metric", "appid": secret},
            "default", self.settings.openweather_monthly_budget, self.settings.openweather_reset_day,
            secret, airport_code=code,
        )
        normalized = normalize_weather_forecast(raw, datetime.now(timezone.utc).isoformat())
        await asyncio.to_thread(self.store.cache, key, normalized)

    async def oag_tomorrow(self, client, code, airport_info, fetched, seen):
        """Fetch tomorrow's scheduled operating flights from OAG Flight Info API v2 (cached to preserve quota)."""
        oag_key = self.settings.oag_api_key.get_secret_value().strip()
        if not oag_key:
            return [], 0
        tz_name = (airport_info or {}).get("timezone") or "UTC"
        try:
            tz = ZoneInfo(tz_name)
        except Exception:
            tz = timezone.utc
        tomorrow_date = (datetime.now(tz).date() + timedelta(days=1)).isoformat()
        cache_key = f"oag_tomorrow:{code}:{tomorrow_date}"
        cached, epoch = await asyncio.to_thread(self.store.cached, cache_key)
        if cached is not None and datetime.now(timezone.utc).timestamp() - epoch < self.settings.oag_cache_seconds:
            return [], 0

        params = {
            "DepartureAirport": code,
            "DepartureDateTime": tomorrow_date,
            "Codeshare": "Operating",
            "ServiceType": "J",
            "CodeType": "IATA",
            "version": "v2",
        }
        if self.settings.oag_us_domestic_only:
            params["ArrivalCountryCode"] = "US"
        headers = {"Subscription-Key": oag_key, "Accept": "application/json"}
        rows, pages = [], 0
        for _ in range(self.settings.oag_tomorrow_max_pages):
            payload, response_id = await self.request(
                client, "oag", "https://api.oag.com/flight-instances/", params,
                "default", self.settings.oag_monthly_budget, self.settings.oag_reset_day,
                oag_key, airport_code=code, headers=headers,
            )
            pages += 1
            items = payload.get("data")
            if not isinstance(items, list):
                raise ProviderError("oag: data is not a list")
            for row_index, raw in enumerate(items):
                try:
                    record = normalize_oag_flight(raw, fetched)
                except (ValueError, TypeError, KeyError, OverflowError):
                    await asyncio.to_thread(self.raw_store.mark, response_id, row_index, "rejected", reason="Invalid OAG flight record")
                    continue
                if record and record["ORIGIN"] == code and record["FLIGHT_KEY"] not in seen:
                    record["_details"].update(raw_response_id=response_id, raw_row_index=row_index)
                    seen.add(record["FLIGHT_KEY"])
                    rows.append(record)
                else:
                    await asyncio.to_thread(
                        self.raw_store.mark, response_id, row_index,
                        "duplicate" if record else "rejected",
                        reason=None if record else "Missing or invalid required OAG flight fields",
                        flight_key=record["FLIGHT_KEY"] if record else None,
                    )
            next_url = (payload.get("paging") or {}).get("next") if isinstance(payload.get("paging"), dict) else None
            if not next_url:
                break
            next_qs = parse_qs(urlparse(next_url).query)
            after_cursor = (next_qs.get("After") or [None])[0]
            if not after_cursor:
                break
            params = {**params, "After": after_cursor}

        await asyncio.to_thread(self.store.cache, cache_key, {
            "airport": code, "target_date": tomorrow_date, "count": len(rows), "fetched_at": fetched,
        })
        return rows, pages

    async def fetch(self):
        fetched = datetime.now(timezone.utc).isoformat()
        rows, warnings, seen = [], [], set()
        pages = 0
        max_pages = self.settings.airlabs_max_pages
        async with httpx.AsyncClient(timeout=20, transport=self.transport) as client:
            for account in self.accounts:
                if not account.key:
                    warnings.append(f"{account.name}: missing AirLabs key")
                    continue
                for code in account.airports:
                    # A failed airport must not prevent processing another account/airport.
                    try:
                        previous_page = None
                        page_numbers = range(max_pages) if max_pages else count()
                        for page in page_numbers:
                            payload, response_id = await self.airlabs(client, account, "schedules", {"dep_iata": code, "limit": 50, "offset": page*50})
                            pages += 1
                            schedule_rows = payload["response"]
                            for row_index, raw in enumerate(schedule_rows):
                                if not isinstance(raw, dict) or raw.get("dep_iata") != code:
                                    await asyncio.to_thread(self.raw_store.mark, response_id, row_index, "rejected", reason="Invalid row or departure airport outside requested scope")
                                    continue
                                origin, destination = {}, {}
                                for airport_code in (code, raw.get("arr_iata")):
                                    if not airport_code:
                                        continue
                                    try:
                                        info = await self.airport(client, account, airport_code)
                                        if airport_code == code:
                                            origin = info
                                        else:
                                            destination = info
                                    except ProviderError as exc:
                                        warnings.append(str(exc))
                                try:
                                    record = normalize_schedule(raw, origin, destination, fetched)
                                except (ValueError, TypeError, KeyError, OverflowError):
                                    await asyncio.to_thread(self.raw_store.mark, response_id, row_index, "rejected", reason="Invalid schedule or timezone")
                                    warnings.append("Skipped a flight with invalid schedule/timezone")
                                    continue
                                if record and record["FLIGHT_KEY"] not in seen:
                                    record["_details"].update(raw_response_id=response_id, raw_row_index=row_index)
                                    seen.add(record["FLIGHT_KEY"])
                                    rows.append(record)
                                else:
                                    await asyncio.to_thread(self.raw_store.mark, response_id, row_index,
                                        "duplicate" if record else "rejected",
                                        reason=None if record else "Missing or invalid required flight fields",
                                        flight_key=record["FLIGHT_KEY"] if record else None)
                            more = payload.get("request", {}).get("has_more")
                            if more is None:
                                more = len(schedule_rows) == 50
                            if not more:
                                break
                            if max_pages and page + 1 == max_pages:
                                warnings.append(f"{code}: page cap reached; coverage is partial")
                            if not max_pages and (not schedule_rows or schedule_rows == previous_page):
                                warnings.append(f"{code}: AirLabs pagination stopped advancing; coverage is partial")
                                break
                            previous_page = schedule_rows
                    except ProviderError as exc:
                        warnings.append(f"{account.name}/{code}: {exc}")
                    airport = {}
                    try:
                        airport, _ = await asyncio.to_thread(self.store.cached, f"airport:{code}")
                        await self.weather(client, code, airport or {})
                        await self.weather_forecast(client, code, airport or {})
                    except ProviderError as exc:
                        warnings.append(str(exc))
                    try:
                        oag_rows, oag_pages = await self.oag_tomorrow(client, code, airport or {}, fetched, seen)
                        rows.extend(oag_rows)
                        pages += oag_pages
                    except ProviderError as exc:
                        warnings.append(f"oag/{code}: {exc}")
        if not self.settings.openweather_api_key.get_secret_value():
            warnings.append("OpenWeather key missing; real weather is unavailable")
        self.last_status = {"state": "fetched" if rows else "no_new_data", "checked_at": fetched,
            "received": len(rows), "schedule_requests_succeeded": pages, "warnings": sorted(set(warnings))}
        await asyncio.to_thread(self.store.cache, "ingestion_status", self.last_status)
        return {"source": "airlabs", "fetched_at": fetched, "data": rows}
