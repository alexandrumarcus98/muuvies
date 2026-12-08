from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field


# Auth & Vault
class RegisterRequest(BaseModel):
    username: str
    email: str
    password: str
    invite_code: str | None = None


class AuthConfigResponse(BaseModel):
    allow_registration: bool
    invite_required: bool
    vault_timeout_minutes: int
    require_email_verification: bool = False


class VerificationSentResponse(BaseModel):
    status: str = "verification_sent"
    email: str
    message: str


class VerifyEmailRequest(BaseModel):
    token: str = Field(..., min_length=1, max_length=512)


class ResendVerificationRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)


class ForgotPasswordRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)


class ResetPasswordRequest(BaseModel):
    token: str = Field(..., min_length=1, max_length=512)
    new_password: str = Field(..., min_length=1, max_length=256)


class UserResponse(BaseModel):
    id: int
    username: str
    email: str
    role: str
    is_active: bool
    created_at: datetime


class LoginRequest(BaseModel):
    username: str  # Accepts username or email
    password: str


class LoginResponse(BaseModel):
    success: bool
    username: str
    email: str | None = None
    role: str = "user"
    vault_unlocked: bool
    message: str


class VaultUnlockRequest(BaseModel):
    pin: str


class VaultStatusResponse(BaseModel):
    unlocked: bool
    expires_in_seconds: int = 0
    message: str


class PasskeyOptionsResponse(BaseModel):
    challenge_id: str
    options: dict[str, Any]


class PasskeyRegisterVerifyRequest(BaseModel):
    challenge_id: str = Field(..., min_length=8, max_length=256)
    credential: dict[str, Any]
    device_name: str = Field(default="Passkey", max_length=128)


class PasskeyAuthVerifyRequest(BaseModel):
    challenge_id: str = Field(..., min_length=8, max_length=256)
    credential: dict[str, Any]


class PasskeyInfo(BaseModel):
    id: int
    device_name: str
    transports: list[str] = Field(default_factory=list)
    sign_count: int = 0
    created_at: datetime
    last_used_at: datetime | None = None


class PasskeyListResponse(BaseModel):
    passkeys: list[PasskeyInfo] = Field(default_factory=list)


# Search & AI
class SearchRequest(BaseModel):
    query: str
    category: str = "All"  # All, Movies, TV Shows, Adult
    format_filter: str = "all"  # all, 2160p, 1080p, 720p, 480p, vr, mp4, hevc
    ai_smart_search: bool = False
    deep: bool = False
    limit: int = 100
    page: int = 1
    page_size: int = 20
    sort_by: str = "smart"  # smart, seeders, size_desc, size_asc, newest


class QualityBadge(BaseModel):
    label: str
    color: str = "blue"  # green, blue, yellow, purple, gray


class SearchResultItem(BaseModel):
    guid: str
    title: str
    category: str
    indexer: str
    sources: list[str] = Field(default_factory=list)
    best_source: str | None = None
    size: int
    size_formatted: str
    seeders: int
    leechers: int
    download_url: str | None = None
    magnet_url: str | None = None
    info_hash: str | None = None
    publish_date: str | None = None
    already_grabbed: bool = False
    can_grab: bool = True
    in_library: bool = False
    library_item_title: str | None = None
    library_item_id: str | None = None
    quality_score: int | None = None
    muuvies_score: float | None = None
    badges: list[QualityBadge] = Field(default_factory=list)
    ai_pick: bool = False
    ai_analysis: str | None = None
    preview_token: str | None = None
    res: str | None = None


class AdultPreviewImage(BaseModel):
    id: str
    role: str


class AdultPreviewResponse(BaseModel):
    images: list[AdultPreviewImage] = Field(default_factory=list)
    source: str


class SmartRankingSummary(BaseModel):
    ai_active: bool
    query_intent: str | None = None
    recommended_guid: str | None = None
    recommended_title: str | None = None
    recommendation_reason: str | None = None
    model_used: str | None = None


class CuratorCandidateInput(BaseModel):
    guid: str
    title: str
    size: int = 0
    size_formatted: str = ""
    seeders: int = 0
    indexer: str = "Unknown"
    sources: list[str] = Field(default_factory=list)
    quality_score: int | None = None
    muuvies_score: float | None = None
    badges: list[QualityBadge] = Field(default_factory=list)
    in_library: bool = False


class CuratorRequest(BaseModel):
    query: str
    category: str = "All"
    format_filter: str = "all"
    candidates: list[CuratorCandidateInput] = Field(default_factory=list)


class CuratorResponse(BaseModel):
    ai_ranking: SmartRankingSummary | None = None
    ratings: dict[str, str] = Field(default_factory=dict)
    cached: bool = False


class SearchResponse(BaseModel):
    query: str
    category: str
    format_filter: str = "all"
    total_results: int
    page: int = 1
    page_size: int = 20
    total_pages: int = 1
    total_found: int = 0
    results: list[SearchResultItem]
    ai_ranking: SmartRankingSummary | None = None
    vault_active: bool = False  # True if stealth mode active
    deep_active: bool = False
    partial: bool = False
    slow_indexers: list[str] = Field(default_factory=list)
    skipped_indexers: list[str] = Field(default_factory=list)
    duration_ms: int | None = None


class SearchSuggestionItem(BaseModel):
    title: str
    category: str = "Media"  # Movie, TV Series, History
    year: int | None = None
    source: str = "library"  # library, history, trending


class SearchSuggestionsResponse(BaseModel):
    query: str
    suggestions: list[SearchSuggestionItem]


# Grabbing
class QuickGrabRequest(BaseModel):
    title: str
    download_url: str | None = None
    magnet_url: str | None = None
    info_hash: str | None = None
    category: str = "Movies"  # Movies, TV Shows, adult
    indexer: str = "Unknown"
    size: int = 0
    # Watch while downloading: sequential download + first/last pieces first.
    stream: bool = False


class ArrMonitorRequest(BaseModel):
    title: str
    category: str = "Movies"  # Movies, TV Shows, adult
    indexer: str = "Unknown"
    size: int = 0
    guid: str | None = None
    download_url: str | None = None
    magnet_url: str | None = None
    info_hash: str | None = None
    year: int | None = None
    tmdb_id: int | None = None
    tvdb_id: int | None = None


class GrabResponse(BaseModel):
    success: bool
    target: str  # qbittorrent, radarr, sonarr, whisparr
    message: str
    info_hash: str | None = None
    history_id: int | None = None


class GrabHistoryItem(BaseModel):
    id: int
    title: str
    category: str
    indexer: str
    size: int
    size_formatted: str
    target: str
    status: str
    info_hash: str | None = None
    created_at: datetime


# Queue
class TorrentQueueItem(BaseModel):
    hash: str
    name: str
    size: int
    size_formatted: str
    progress: float  # 0.0 - 100.0
    download_speed: int
    upload_speed: int
    download_speed_formatted: str
    upload_speed_formatted: str
    eta_seconds: int
    eta_formatted: str
    state: str
    category: str
    seeds: int
    peers: int
    # Sequential + first/last-piece priority on: can be watched while downloading.
    streaming: bool = False


class QueueActionRequest(BaseModel):
    hashes: list[str]
    action: str  # pause, resume, delete
    delete_files: bool = False


# Telemetry
class ServiceStatus(BaseModel):
    name: str
    connected: bool
    status_code: int | None = None
    latency_ms: float | None = None
    version: str | None = None
    url: str
    launcher_url: str
    protected_by_vault: bool = False


class TelemetryResponse(BaseModel):
    services: list[ServiceStatus]
    download_speed_bps: int
    upload_speed_bps: int
    download_speed_formatted: str
    upload_speed_formatted: str
    free_disk_space_bytes: int
    free_disk_space_formatted: str
    # Admin-only infra details; empty strings for everyone else.
    seedbox_host: str = ""
    jellyfin_web_url: str = ""
    vault_unlocked: bool
    active_torrents_count: int


# Settings
class SettingsUpdateRequest(BaseModel):
    gemini_api_key: str | None = None
    github_token: str | None = None
    ai_provider: str | None = None
    prowlarr_api_key: str | None = None
    radarr_api_key: str | None = None
    sonarr_api_key: str | None = None
    whisparr_api_key: str | None = None
    cross_seed_api_key: str | None = None
    qbittorrent_password: str | None = None
    vault_pin: str | None = None
    sentry_dsn: str | None = None


class SettingsResponse(BaseModel):
    ai_provider: str
    gemini_api_key_configured: bool
    gemini_model: str
    github_token_configured: bool
    github_model: str
    seedbox_host: str
    seedbox_user: str
    qbittorrent_configured: bool
    prowlarr_configured: bool
    radarr_configured: bool
    sonarr_configured: bool
    whisparr_configured: bool
    cross_seed_configured: bool
    vault_pin_configured: bool
    sentry_configured: bool = False


# Playback Progress
class PlaybackProgressUpdate(BaseModel):
    item_id: str = Field(..., min_length=1, max_length=128)
    title: str = Field(default="", max_length=512)
    position_seconds: float = Field(..., ge=0.0)
    duration_seconds: float = Field(default=0.0, ge=0.0)


class PlaybackProgressResponse(BaseModel):
    item_id: str
    title: str = ""
    position_seconds: float = 0.0
    duration_seconds: float = 0.0
    progress_pct: float = 0.0
    completed: bool = False
    updated_at: datetime | None = None
