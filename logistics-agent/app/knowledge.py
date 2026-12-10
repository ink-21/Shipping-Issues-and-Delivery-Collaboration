from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any


STOP_WORDS = ["什么", "为什么", "为何", "怎么", "怎样", "如何", "必须", "需要", "一下", "请问", "告诉我", "相关", "规定"]


def _normalize(value: Any) -> str:
    # 与 Node 版一致，空值按空字符串处理，并统一大小写和连续空白。
    return re.sub(r"\s+", " ", str(value or "")).lower().strip()


def query_terms(query: Any) -> list[str]:
    """提取英文关键词、中文短词及中文二元词元，并保持首次出现顺序。"""
    cleaned = _normalize(query)
    for word in STOP_WORDS:
        cleaned = cleaned.replace(word, " ")
    latin = re.findall(r"[a-z0-9]+(?:[-_.][a-z0-9]+)*", cleaned)
    # 字典键模拟 JavaScript Set 的去重和稳定插入顺序。
    terms = dict.fromkeys(latin)
    for segment in re.findall(r"[\u4e00-\u9fff]+", cleaned):
        if len(segment) <= 4:
            terms.setdefault(segment, None)
        for index in range(len(segment) - 1):
            terms.setdefault(segment[index:index + 2], None)
    return [term for term in terms if len(term) > 1]


class KnowledgeBase:
    """加载本地知识文档并提供可解释的词法检索。"""

    def __init__(self, file_path: str | Path | None = None) -> None:
        if file_path is None:
            file_path = Path(__file__).resolve().parent.parent / "knowledge" / "documents.json"
        self.file_path = Path(file_path)
        # 启动时加载失败应直接暴露，避免上层把不可用知识库当成成功。
        with self.file_path.open("r", encoding="utf-8") as source:
            documents = json.load(source)
        self.documents: list[dict[str, Any]] = []
        for document in documents:
            item = dict(document)
            searchable_parts = [
                document["title"],
                document["content"],
                *(document.get("keywords") or []),
                *(document.get("evidence") or []),
            ]
            item["searchable"] = _normalize(" ".join(str(part) for part in searchable_parts))
            self.documents.append(item)

    def search(self, query: Any, limit: int = 3) -> list[dict[str, Any]]:
        normalized_query = _normalize(query)
        terms = query_terms(query)
        if not normalized_query or not terms:
            return []
        ranked: list[dict[str, Any]] = []
        for document in self.documents:
            score = 0
            for keyword in document.get("keywords") or []:
                normalized_keyword = _normalize(keyword)
                if normalized_keyword in normalized_query:
                    score += max(4, len(normalized_keyword) * 2)
            for term in terms:
                if term in document["searchable"]:
                    score += 2 if len(term) > 2 else 1
            matched_terms = [term for term in terms if term in document["searchable"]]
            ranked.append({
                "id": document["id"],
                "title": document["title"],
                "content": document["content"],
                "source": document["source"],
                "evidence": document["evidence"],
                "score": score,
                "matched_terms": matched_terms[:12],
            })
        ranked = [document for document in ranked if document["score"] > 0]
        ranked.sort(key=lambda document: (-document["score"], document["id"]))
        if not ranked:
            return []
        # 动态阈值过滤通用词碰撞，同时把返回上下文限制在 1 至 5 篇。
        threshold = max(2, ranked[0]["score"] * 0.2)
        result_limit = int(max(1, min(limit, 5)))
        return [document for document in ranked if document["score"] >= threshold][:result_limit]

    def stats(self) -> dict[str, Any]:
        return {
            "documents": len(self.documents),
            "sources": len({document["source"] for document in self.documents}),
            "method": "关键词与中文二元词元检索",
            "ids": [document["id"] for document in self.documents],
        }


__all__ = ["KnowledgeBase", "query_terms"]
