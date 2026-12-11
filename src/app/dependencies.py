"""FastAPI 依赖注入定义。"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Request

from app.config import Settings, settings
from app.services.broadcaster import Broadcaster
from app.services.syslog_backfill import SyslogBackfill
from app.services.syslog_importer import SyslogImporter
from app.services.syslog_receiver import SyslogReceiver
from app.services.syslog_storage import SyslogStorage
from app.services.syslog_store import SyslogStore


def get_settings() -> Settings:
    return settings


def get_broadcaster(request: Request) -> Broadcaster:
    return request.app.state.broadcaster


def get_syslog_store(request: Request) -> SyslogStore:
    return request.app.state.syslog_store


def get_syslog_importer(request: Request) -> SyslogImporter:
    return request.app.state.syslog_importer


def get_syslog_receiver(request: Request) -> SyslogReceiver:
    return request.app.state.syslog_receiver


def get_syslog_backfill(request: Request) -> SyslogBackfill:
    return request.app.state.syslog_backfill


def get_syslog_storage(request: Request) -> SyslogStorage:
    return request.app.state.syslog_storage


SettingsDep = Annotated[Settings, Depends(get_settings)]
BroadcasterDep = Annotated[Broadcaster, Depends(get_broadcaster)]
SyslogStoreDep = Annotated[SyslogStore, Depends(get_syslog_store)]
SyslogImporterDep = Annotated[SyslogImporter, Depends(get_syslog_importer)]
SyslogReceiverDep = Annotated[SyslogReceiver, Depends(get_syslog_receiver)]
SyslogBackfillDep = Annotated[SyslogBackfill, Depends(get_syslog_backfill)]
SyslogStorageDep = Annotated[SyslogStorage, Depends(get_syslog_storage)]
