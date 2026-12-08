import asyncio
import json
import logging
import re
import time
from typing import Any

import sentry_sdk
from google import genai
from google.genai import errors as genai_errors
from google.genai import types

from backend.app.ai_prompts import (
    DIAGNOSIS_SYSTEM_PROMPT,
    REPUTABLE_GROUPS,
    SYSTEM_PROMPT,
    _scrub_adult_text,
    build_curator_user_content,
    check_library_duplicate,
    compress_candidates_for_llm,
    enrich_and_score_heuristically,
    find_library_match,
    heuristic_maintenance_triage,
    is_adult_item,
    parse_release_attributes,
)
from backend.app.config import settings
from backend.app.schemas import SmartRankingSummary
from backend.app.services.cache import curator_cache
from backend.app.services.http_clients import get_search_client
from backend.app.services.search_scoring import matches_adult_marker

logger = logging.getLogger("muuvies.ai_assistant")

__all__ = [
    "REPUTABLE_GROUPS",
    "SYSTEM_PROMPT",
    "MultiProviderReleaseAssistant",
    "_scrub_adult_text",
    "ai_assistant",
    "check_library_duplicate",
    "find_library_match",
    "is_adult_item",
    "parse_release_attributes",
]


class MultiProviderReleaseAssistant:
    def __init__(self):
        self.gemini_model = settings.GEMINI_MODEL
        self.github_model = settings.GITHUB_MODEL
        self._gemini_cooldown_until: float = 0.0
        self._gemini_cooldown_seconds: float = 60.0
        self._gemini_client: genai.Client | None = None
        self._gemini_client_key: str = ""

    def _record_gemini_failure(
        self,
        model: str,
        err: Exception,
        status_code: int | None = None,
    ) -> bool:
        """Log Gemini failure, add Sentry breadcrumb, and trigger short cooldown on 503/429."""
        err_text = str(err)
        err_upper = err_text.upper()
        is_capacity_or_rate = (
            status_code in (429, 503)
            or "503" in err_text
            or "429" in err_text
            or "UNAVAILABLE" in err_upper
            or "RESOURCE_EXHAUSTED" in err_upper
        )
        logger.warning("Gemini generation error with %s (code=%s): %s", model, status_code, err)
        sentry_sdk.add_breadcrumb(
            category="ai.curator",
            message=f"Gemini fallback triggered ({model})",
            level="warning",
            data={"model": model, "status_code": status_code, "error": err_text[:200]},
        )
        if is_capacity_or_rate:
            self._gemini_cooldown_until = time.monotonic() + self._gemini_cooldown_seconds
            logger.info(
                "Activated %.0fs Gemini circuit-breaker cooldown; cascading to Azure OpenAI / fallback",
                self._gemini_cooldown_seconds,
            )
            return True
        return False

    def _get_gemini_client(self) -> genai.Client | None:
        api_key = (settings.GEMINI_API_KEY or "").strip()
        if not api_key:
            return None
        if self._gemini_client is not None and self._gemini_client_key == api_key:
            return self._gemini_client
        try:
            self._gemini_client = genai.Client(api_key=api_key)
            self._gemini_client_key = api_key
            return self._gemini_client
        except Exception:
            return None

    def enrich_and_score_heuristically(
        self,
        query: str,
        releases: list[dict[str, Any]],
        library_items: list[dict[str, Any]],
    ) -> tuple[list[dict[str, Any]], SmartRankingSummary | None]:
        """Synchronously score and badge releases in 0ms without blocking on LLM inference."""
        return enrich_and_score_heuristically(query, releases, library_items)

    def compress_candidates_for_llm(
        self, releases: list[dict[str, Any]], top_n: int = 8
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
        return compress_candidates_for_llm(releases, top_n=top_n)

    def _build_llm_user_content(
        self,
        query: str,
        candidates_summary: list[dict[str, Any]],
        library_items: list[dict[str, Any]],
        user_content_override: str | None = None,
    ) -> str:
        return build_curator_user_content(query, candidates_summary, library_items, user_content_override)

    async def _call_gemini(
        self,
        query: str,
        candidates_summary: list[dict[str, Any]],
        library_items: list[dict[str, Any]],
        system_prompt: str = SYSTEM_PROMPT,
        user_content_override: str | None = None,
    ) -> tuple[dict, str] | None:
        now = time.monotonic()
        if now < self._gemini_cooldown_until:
            remaining = max(1, round(self._gemini_cooldown_until - now))
            logger.info("Skipping Gemini during capacity cooldown (%ss remaining)", remaining)
            return None

        client = self._get_gemini_client()
        if not client:
            return None

        user_content = self._build_llm_user_content(query, candidates_summary, library_items, user_content_override)

        models_to_try = list(
            dict.fromkeys(
                [
                    settings.GEMINI_MODEL or self.gemini_model,
                    "gemini-3.5-flash-lite",
                    "gemini-3.1-flash-lite",
                ]
            )
        )
        for model in models_to_try:
            try:
                response = await asyncio.wait_for(
                    client.aio.models.generate_content(
                        model=model,
                        contents=user_content,
                        config=types.GenerateContentConfig(
                            system_instruction=system_prompt,
                            response_mime_type="application/json",
                            temperature=0.2,
                        ),
                    ),
                    timeout=8.0,
                )
                if response.text:
                    return json.loads(response.text), f"Google Gemini ({model})"
            except genai_errors.APIError as e:
                if self._record_gemini_failure(model, e, status_code=getattr(e, "code", None)):
                    break
            except TimeoutError as e:
                self._record_gemini_failure(model, e)
                break
            except Exception as e:
                if self._record_gemini_failure(model, e):
                    break
        return None

    async def _call_github_models(
        self,
        query: str,
        candidates_summary: list[dict[str, Any]],
        library_items: list[dict[str, Any]],
        system_prompt: str = SYSTEM_PROMPT,
        user_content_override: str | None = None,
    ) -> tuple[dict, str] | None:
        token = settings.GITHUB_TOKEN
        if not token:
            return None

        user_content = self._build_llm_user_content(query, candidates_summary, library_items, user_content_override)

        headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": settings.GITHUB_MODEL or self.github_model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content},
            ],
            "temperature": 0.2,
            "response_format": {"type": "json_object"},
        }

        try:
            client = get_search_client()
            res = await client.post(
                settings.GITHUB_MODELS_URL,
                headers=headers,
                json=payload,
                timeout=10.0,
            )
            if res.status_code == 200:
                data = res.json()
                content = data["choices"][0]["message"]["content"]
                return json.loads(content), f"GitHub Models ({settings.GITHUB_MODEL or self.github_model})"
        except Exception as e:
            logger.warning("GitHub Models error: %s", e)
        return None

    async def _call_azure_openai(
        self,
        query: str,
        candidates_summary: list[dict[str, Any]],
        library_items: list[dict[str, Any]],
        system_prompt: str = SYSTEM_PROMPT,
        user_content_override: str | None = None,
    ) -> tuple[dict, str] | None:
        key = settings.AZURE_OPENAI_API_KEY
        if not key:
            return None

        deployment = settings.AZURE_OPENAI_DEPLOYMENT or "gpt-5-mini"
        endpoint = settings.AZURE_OPENAI_ENDPOINT or ""

        match = re.search(r"https://([^.]+)\.(?:services\.ai|openai)\.azure\.com", endpoint)
        if match:
            res_name = match.group(1)
            url = f"https://{res_name}.openai.azure.com/openai/deployments/{deployment}/chat/completions?api-version=2024-06-01"
        elif "deployments" in endpoint:
            url = endpoint
        else:
            url = f"{endpoint.rstrip('/')}/openai/deployments/{deployment}/chat/completions?api-version=2024-06-01"

        user_content = self._build_llm_user_content(query, candidates_summary, library_items, user_content_override)

        headers = {
            "api-key": key,
            "Content-Type": "application/json",
        }
        payload = {
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content},
            ],
            "response_format": {"type": "json_object"},
            "max_completion_tokens": 500,
        }

        try:
            client = get_search_client()
            res = await client.post(url, headers=headers, json=payload, timeout=8.0)
            if res.status_code == 200:
                data = res.json()
                content = data["choices"][0]["message"]["content"]
                return json.loads(content), f"Azure OpenAI ({deployment})"
            logger.warning("Azure OpenAI error: %s - %s", res.status_code, res.text[:150])
        except Exception as e:
            logger.warning("Azure OpenAI exception: %s", e)
        return None

    async def _dispatch_llm_providers(
        self,
        query: str,
        candidates_summary: list[dict[str, Any]],
        library_items: list[dict[str, Any]],
        system_prompt: str = SYSTEM_PROMPT,
        user_content_override: str | None = None,
    ) -> tuple[dict, str] | None:
        provider = (settings.AI_PROVIDER or "auto").lower()
        if provider == "none":
            return None

        if provider == "azure":
            order = [
                (bool(settings.AZURE_OPENAI_API_KEY), self._call_azure_openai),
                (bool(settings.GEMINI_API_KEY), self._call_gemini),
                (bool(settings.GITHUB_TOKEN), self._call_github_models),
            ]
        elif provider == "gemini":
            order = [
                (bool(settings.GEMINI_API_KEY), self._call_gemini),
                (bool(settings.AZURE_OPENAI_API_KEY), self._call_azure_openai),
                (bool(settings.GITHUB_TOKEN), self._call_github_models),
            ]
        elif provider == "github":
            order = [
                (bool(settings.GITHUB_TOKEN), self._call_github_models),
                (bool(settings.AZURE_OPENAI_API_KEY), self._call_azure_openai),
                (bool(settings.GEMINI_API_KEY), self._call_gemini),
            ]
        else:  # "auto": gemini-3.5-flash-lite -> gpt-5-mini -> github models
            order = [
                (bool(settings.GEMINI_API_KEY), self._call_gemini),
                (bool(settings.AZURE_OPENAI_API_KEY), self._call_azure_openai),
                (bool(settings.GITHUB_TOKEN), self._call_github_models),
            ]

        for enabled, fn in order:
            if not enabled:
                continue
            try:
                res = await fn(
                    query,
                    candidates_summary,
                    library_items,
                    system_prompt=system_prompt,
                    user_content_override=user_content_override,
                )
                if res:
                    return res
            except Exception as e:
                logger.warning("LLM provider %s failed unexpectedly: %s", fn.__name__, e)
                sentry_sdk.add_breadcrumb(
                    category="ai.curator",
                    message=f"Provider {fn.__name__} failed unexpectedly",
                    level="warning",
                    data={"error": str(e)[:200]},
                )
        return None

    async def curate_top_candidates(
        self,
        query: str,
        releases: list[dict[str, Any]],
        library_items: list[dict[str, Any]] | None = None,
        category: str = "All",
    ) -> tuple[SmartRankingSummary | None, dict[str, str], bool]:
        """Run or fetch cached 30m LLM curation over compressed top 8 releases."""
        if not releases:
            return None, {}, False

        # Strict privacy: never send Adult Vault queries, indexers, or Whisparr items to external AI providers
        cat_lower = (category or "").strip().lower()
        if "adult" in cat_lower or "xxx" in cat_lower or matches_adult_marker(query or "", include_adult_word=False):
            _, summary = self.enrich_and_score_heuristically(query, releases, library_items or [])
            return summary, {}, False

        safe_releases = [r for r in releases if not is_adult_item(r)]
        safe_library = [it for it in (library_items or []) if not is_adult_item(it)]
        if not safe_releases:
            _, summary = self.enrich_and_score_heuristically(query, releases, library_items or [])
            return summary, {}, False

        top_originals, compressed_candidates, top_hash = self.compress_candidates_for_llm(safe_releases, top_n=15)
        cache_key = f"{query.strip().lower()}::{top_hash}"

        cached = curator_cache.get(cache_key)
        if cached:
            return cached["summary"], cached["ratings"], True

        try:
            ai_result = await self._dispatch_llm_providers(
                query=query,
                candidates_summary=compressed_candidates,
                library_items=safe_library,
            )
            if not ai_result:
                _, heuristic_summary = self.enrich_and_score_heuristically(query, releases, library_items or [])
                return heuristic_summary, {}, False

            ai_data, model_name = ai_result
            if not isinstance(ai_data, dict):
                raise ValueError("LLM curator returned non-object JSON payload")

            title_to_item = {str(r.get("title", "")).strip(): r for r in top_originals}
            norm_title_to_item = {str(r.get("title", "")).strip().lower(): r for r in top_originals}
            guid_to_item = {str(r.get("guid", "")): r for r in top_originals}

            rec_title = ai_data.get("recommended_title")
            rec_guid = ai_data.get("recommended_guid")
            matched_rec = None
            if rec_guid and str(rec_guid) in guid_to_item:
                matched_rec = guid_to_item[str(rec_guid)]
            elif rec_title:
                matched_rec = title_to_item.get(str(rec_title).strip()) or norm_title_to_item.get(
                    str(rec_title).strip().lower()
                )
            if not matched_rec and top_originals:
                matched_rec = top_originals[0]

            ratings_map: dict[str, str] = {}
            for entry in ai_data.get("ratings", []):
                if not isinstance(entry, dict):
                    continue
                note = entry.get("note")
                if not note:
                    continue
                e_guid = entry.get("guid")
                e_title = entry.get("title")
                target = None
                if e_guid and str(e_guid) in guid_to_item:
                    target = guid_to_item[str(e_guid)]
                elif e_title:
                    target = title_to_item.get(str(e_title).strip()) or norm_title_to_item.get(
                        str(e_title).strip().lower()
                    )
                if target and target.get("guid"):
                    ratings_map[str(target["guid"])] = str(note)

            summary = SmartRankingSummary(
                ai_active=True,
                query_intent=ai_data.get("query_intent", "Natural language media query"),
                recommended_guid=matched_rec.get("guid") if matched_rec else rec_guid,
                recommended_title=matched_rec.get("title") if matched_rec else rec_title,
                recommendation_reason=ai_data.get("recommendation_reason"),
                model_used=model_name,
            )

            curator_cache.set(cache_key, {"summary": summary, "ratings": ratings_map})
            return summary, ratings_map, False
        except Exception as exc:
            logger.warning(
                "Curator LLM chain failed (%s): %s; falling back to Heuristic Rules Engine",
                type(exc).__name__,
                exc,
            )
            sentry_sdk.add_breadcrumb(
                category="ai.curator",
                message="Curator fell back to heuristic rules engine",
                level="warning",
                data={"error_type": type(exc).__name__, "error": str(exc)[:200]},
            )
            _, heuristic_summary = self.enrich_and_score_heuristically(query, releases, library_items or [])
            return heuristic_summary, {}, False

    async def analyze_and_rank(
        self,
        query: str,
        releases: list[dict[str, Any]],
        library_items: list[dict[str, Any]],
        category: str = "All",
    ) -> tuple[list[dict[str, Any]], SmartRankingSummary | None]:
        """Full heuristic + optional LLM ranking helper for callers opting into blocking curation."""
        enriched, heuristic_summary = self.enrich_and_score_heuristically(query, releases, library_items)
        if not enriched:
            return [], None

        summary, ratings_map, _ = await self.curate_top_candidates(
            query=query,
            releases=enriched,
            library_items=library_items,
            category=category,
        )
        if summary and summary.ai_active:
            for r in enriched:
                guid = r.get("guid")
                if guid == summary.recommended_guid:
                    r["ai_pick"] = True
                    r["ai_analysis"] = summary.recommendation_reason
                    r["quality_score"] = max(r.get("quality_score", 50), 98)
                else:
                    r["ai_pick"] = False
                if guid in ratings_map and not r.get("ai_analysis"):
                    r["ai_analysis"] = ratings_map[guid]
            return enriched, summary

        return enriched, heuristic_summary

    def _heuristic_maintenance_triage(self, report: dict[str, Any]) -> dict[str, Any]:
        return heuristic_maintenance_triage(report)

    async def diagnose_maintenance_issues(self, report: dict[str, Any]) -> dict[str, Any]:
        """On-demand LLM triage (Gemini -> Azure -> GitHub -> Heuristic) over maintenance snapshot."""
        heuristic = self._heuristic_maintenance_triage(report)
        if not report.get("issue_count"):
            return heuristic

        # Strictly scrub Adult / Whisparr / Vault indexer references before any external LLM prompt leaves the server
        scrubbed_stalled = []
        for t in (report.get("stalled_torrents") or [])[:8]:
            adult_t = is_adult_item(t)
            scrubbed_stalled.append(
                {
                    "name": "[Vault Item]" if adult_t else _scrub_adult_text(str(t.get("name") or "")),
                    "state": t.get("state"),
                    "hours": t.get("stalled_hours"),
                }
            )

        scrubbed_warnings = []
        for w in (report.get("arr_warnings") or [])[:8]:
            adult_w = str(w.get("service") or "").strip().lower() == "whisparr"
            scrubbed_warnings.append(
                {
                    "service": "[Vault]" if adult_w else w.get("service"),
                    "title": "[Vault Item]" if adult_w else _scrub_adult_text(str(w.get("title") or "")),
                    "messages": ["[Vault Item]"]
                    if adult_w
                    else [_scrub_adult_text(str(m)) for m in (w.get("messages") or [])[:2]],
                }
            )

        scrubbed_indexers = []
        for i in (report.get("indexer_issues") or [])[:8]:
            idx_name = str(i.get("indexer") or "")
            idx_msg = str(i.get("message") or "")[:120]
            if matches_adult_marker(idx_name) or matches_adult_marker(idx_msg):
                scrubbed_indexers.append(
                    {
                        "indexer": "[Vault Item]",
                        "kind": i.get("kind"),
                        "message": "[Vault Item]",
                    }
                )
            else:
                scrubbed_indexers.append({"indexer": idx_name, "kind": i.get("kind"), "message": idx_msg})

        scrubbed = {
            "disk_free": report.get("disk_free_formatted"),
            "low_disk_space": report.get("low_disk_space"),
            "reclaimable_gb": report.get("reclaimable_gb"),
            "seeding_locked_gb": report.get("seeding_locked_gb"),
            "stalled_torrents": scrubbed_stalled,
            "arr_warnings": scrubbed_warnings,
            "indexer_issues": scrubbed_indexers,
            "duplicate_groups": len(report.get("duplicates") or []),
            "heavy_files_count": len(report.get("heavy_files") or []),
        }
        snapshot_json = json.dumps(scrubbed, separators=(",", ":"))
        user_prompt = f"Diagnose this seedbox/arr watchdog snapshot and prioritize concrete fixes:\n{snapshot_json}"
        try:
            ai_res = await self._dispatch_llm_providers(
                query="maintenance-triage",
                candidates_summary=[],
                library_items=[],
                system_prompt=DIAGNOSIS_SYSTEM_PROMPT,
                user_content_override=user_prompt,
            )
            if ai_res and isinstance(ai_res[0], dict):
                payload, model_name = ai_res
                return {
                    "ai_active": True,
                    "model_used": model_name,
                    "summary": str(payload.get("summary") or heuristic["summary"]),
                    "recommended_actions": [
                        str(a) for a in (payload.get("recommended_actions") or heuristic["recommended_actions"])
                    ][:6],
                }
        except Exception as exc:
            logger.warning("AI maintenance triage fell back to heuristics: %s", exc)
        return heuristic


ai_assistant = MultiProviderReleaseAssistant()
