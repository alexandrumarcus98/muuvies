"""TypedDict definitions for upstream Prowlarr, *arr, and qBittorrent JSON payloads."""

from __future__ import annotations

from typing import TypedDict


class ProwlarrCategory(TypedDict, total=False):
    id: int
    name: str
    subCategories: list[ProwlarrCategory]


class ProwlarrIndexer(TypedDict, total=False):
    id: int
    name: str
    enable: bool
    protocol: str
    privacy: str
    categories: list[ProwlarrCategory]


class ProwlarrIndexerStatus(TypedDict, total=False):
    indexerId: int
    initialFailure: str
    mostRecentFailure: str
    escalationLevel: int
    disabledTill: str


class ProwlarrHealthItem(TypedDict, total=False):
    source: str
    type: str
    message: str
    wikiUrl: str


class ProwlarrHealthStatusPayload(TypedDict, total=False):
    reachable: bool
    indexers: list[ProwlarrIndexer]
    statuses: list[ProwlarrIndexerStatus]
    health: list[ProwlarrHealthItem]
    error: str


class ProwlarrSearchItem(TypedDict, total=False):
    guid: str
    title: str
    size: int
    seeders: int
    leechers: int
    indexer: str
    indexerId: int
    infoHash: str
    magnetUrl: str
    downloadUrl: str
    infoUrl: str
    publishDate: str
    categories: list[ProwlarrCategory]


class ArrMediaFile(TypedDict, total=False):
    id: int
    path: str
    size: int


class ArrStatistics(TypedDict, total=False):
    episodeFileCount: int
    sizeOnDisk: int


class ArrRawItem(TypedDict, total=False):
    id: int
    title: str
    cleanTitle: str
    year: int
    hasFile: bool
    monitored: bool
    sizeOnDisk: int
    movieFile: ArrMediaFile
    statistics: ArrStatistics


class ArrQueueItem(TypedDict, total=False):
    id: int
    title: str
    status: str
    trackedDownloadStatus: str
    trackedDownloadState: str
    size: int
    sizeleft: int
    errorMessage: str
    statusMessages: list[dict[str, object]]
    protocol: str
    downloadClient: str
    indexer: str


class QBitTorrentInfo(TypedDict, total=False):
    hash: str
    name: str
    size: int
    progress: float
    dlspeed: int
    upspeed: int
    eta: int
    state: str
    category: str
    save_path: str
    content_path: str
    tracker: str
    num_seeds: int
    num_leechs: int
    added_on: int
    ratio: float


class QBitTorrentFile(TypedDict, total=False):
    index: int
    name: str
    size: int
    progress: float
    priority: int
    is_seed: bool
    piece_range: list[int]


class QBitTorrentProperties(TypedDict, total=False):
    save_path: str
    piece_size: int
    pieces_num: int
    pieces_have: int
    total_size: int


class QBitTransferInfo(TypedDict, total=False):
    dl_info_speed: int
    up_info_speed: int
    dl_info_data: int
    up_info_data: int
    connection_status: str
