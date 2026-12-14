import json
import math
import re
from typing import Any, Dict, List, Optional


class HybridRetriever:
    """
    Permission-filtered hybrid retrieval and reranking engine combining BM25 lexical
    scoring, dense vector cosine similarity, Reciprocal Rank Fusion (RRF), and
    phrase/section reranking with strict user ownership boundaries.
    """

    BM25_K1 = 1.5
    BM25_B = 0.75
    RRF_K = 60.0

    @staticmethod
    def _wrap_untrusted_chunk(
        text: str,
        source: str,
        page_number: Optional[int] = None,
        section_label: Optional[str] = None,
    ) -> str:
        """Serialize retrieved text as JSON data; this is context separation, not a model security boundary."""
        sanitized = text.replace("\x00", "").strip()
        payload: Dict[str, Any] = {"source": source, "document_text": sanitized}
        if page_number is not None:
            payload["page_number"] = page_number
        if section_label:
            payload["section_label"] = section_label
        return json.dumps(payload, ensure_ascii=False)

    @staticmethod
    def _tokenize(text: str) -> List[str]:
        """Case-folded alphanumeric token extraction."""
        return [t for t in re.findall(r"[\w'-]{2,}", text.casefold()) if t]

    @staticmethod
    def _cosine_similarity(vec_a: List[float], vec_b: List[float]) -> float:
        """Compute cosine similarity between two numeric vectors."""
        if not vec_a or not vec_b or len(vec_a) != len(vec_b):
            return 0.0
        dot = sum(a * b for a, b in zip(vec_a, vec_b))
        norm_a = math.sqrt(sum(a * a for a in vec_a))
        norm_b = math.sqrt(sum(b * b for b in vec_b))
        if norm_a == 0.0 or norm_b == 0.0:
            return 0.0
        return max(0.0, min(1.0, dot / (norm_a * norm_b)))

    def _score_bm25(
        self,
        query_terms: set[str],
        doc_tokens: List[str],
        doc_lengths: List[int],
        df_map: Dict[str, int],
        total_docs: int,
    ) -> float:
        """Calculate BM25 relevance score with Okapi saturation and length normalization."""
        if not query_terms or not doc_tokens or total_docs == 0:
            return 0.0

        avgdl = (sum(doc_lengths) / total_docs) if total_docs > 0 else 1.0
        dl = len(doc_tokens)
        score = 0.0

        tf_map: Dict[str, int] = {}
        for token in doc_tokens:
            tf_map[token] = tf_map.get(token, 0) + 1

        for term in query_terms:
            if term not in tf_map:
                continue
            tf = tf_map[term]
            df = df_map.get(term, 0)
            idf = math.log(1.0 + (total_docs - df + 0.5) / (df + 0.5))
            numerator = tf * (self.BM25_K1 + 1.0)
            denominator = tf + self.BM25_K1 * (1.0 - self.BM25_B + self.BM25_B * (dl / avgdl))
            score += idf * (numerator / denominator)

        return max(0.0, score)

    @staticmethod
    def _matches_filters(chunk: Dict[str, Any], filters: Optional[Dict[str, Any]]) -> bool:
        if not filters:
            return True
        kb_ids = filters.get("knowledge_base_ids")
        if isinstance(kb_ids, list) and kb_ids:
            if chunk.get("knowledge_base_id") not in kb_ids:
                return False
        filename = filters.get("filename")
        if filename:
            chunk_title = str(chunk.get("title") or chunk.get("source") or "")
            if filename.lower() not in chunk_title.lower():
                return False
        mime_type = filters.get("mime_type")
        if mime_type and chunk.get("mime_type") != mime_type:
            return False
        page_num = filters.get("page_number")
        if page_num is not None and chunk.get("page_number") != page_num:
            return False
        return True

    def retrieve(
        self,
        query: str,
        knowledge_chunks: List[Dict[str, Any]],
        user_id: str,
        workspace_id: Optional[str] = None,
        top_k: int = 5,
        semantic_weight: float = 0.55,
        query_embedding: Optional[List[float]] = None,
        min_relevance: float = 0.0,
        filters: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        """
        Perform owner-isolated hybrid retrieval (BM25 + dense vector RRF + reranking).
        Never fabricates dense vectors when real embeddings are absent; explicitly marks
        retrieval_mode as 'bm25_fallback' vs 'hybrid_dense_bm25'.
        """
        if not user_id or not user_id.strip():
            return []

        query_tokens = self._tokenize(query)
        query_terms = set(query_tokens)
        if not query_terms and not query_embedding:
            return []

        eligible_chunks = []
        for chunk in knowledge_chunks:
            if chunk.get("user_id") != user_id:
                continue
            if workspace_id is not None and chunk.get("workspace_id") not in (None, workspace_id):
                continue
            if not self._matches_filters(chunk, filters):
                continue
            raw_text = str(chunk.get("text") or "")
            if not raw_text.strip():
                continue
            emb = chunk.get("embedding")
            valid_emb = emb if isinstance(emb, list) and len(emb) > 0 else None
            pre_sim = chunk.get("precomputed_semantic_score")
            eligible_chunks.append({
                "chunk": chunk,
                "text": raw_text,
                "tokens": self._tokenize(raw_text),
                "embedding": valid_emb,
                "pre_sim": float(pre_sim) if isinstance(pre_sim, (int, float)) else None,
            })

        if not eligible_chunks:
            return []

        total_docs = len(eligible_chunks)
        doc_lengths = [len(item["tokens"]) for item in eligible_chunks]
        df_map: Dict[str, int] = {
            term: sum(1 for item in eligible_chunks if term in item["tokens"])
            for term in query_terms
        }

        has_dense_signal = False
        raw_scored = []
        for item in eligible_chunks:
            chunk = item["chunk"]
            raw_text = item["text"]
            tokens = item["tokens"]

            bm25_score = self._score_bm25(query_terms, tokens, doc_lengths, df_map, total_docs)
            overlap_count = sum(1 for term in query_terms if term in tokens)
            lexical_coverage = (overlap_count / len(query_terms)) if query_terms else 0.0

            semantic_score = 0.0
            if query_embedding and item["embedding"] and len(query_embedding) == len(item["embedding"]):
                semantic_score = self._cosine_similarity(query_embedding, item["embedding"])
                has_dense_signal = True
            elif item["pre_sim"] is not None:
                semantic_score = max(0.0, min(1.0, item["pre_sim"]))
                has_dense_signal = True

            if overlap_count == 0 and semantic_score <= 0.0:
                continue

            raw_scored.append({
                "item": item,
                "bm25": bm25_score,
                "lexical_norm": max(lexical_coverage, min(1.0, bm25_score / 4.5)),
                "semantic": semantic_score,
                "overlap": overlap_count,
            })

        if not raw_scored:
            return []

        # Compute RRF ranks for reciprocal rank fusion + reranking
        bm25_ranked = sorted(range(len(raw_scored)), key=lambda i: raw_scored[i]["bm25"], reverse=True)
        sem_ranked = sorted(range(len(raw_scored)), key=lambda i: raw_scored[i]["semantic"], reverse=True)
        bm25_pos = {idx: rank + 1 for rank, idx in enumerate(bm25_ranked)}
        sem_pos = {idx: rank + 1 for rank, idx in enumerate(sem_ranked)}
        max_rrf = 2.0 / (self.RRF_K + 1.0)

        norm_query = " ".join(query_tokens)
        retrieval_mode = "hybrid_dense_bm25" if has_dense_signal else "bm25_fallback"

        scored_candidates: List[Dict[str, Any]] = []
        for idx, entry in enumerate(raw_scored):
            item = entry["item"]
            chunk = item["chunk"]
            raw_text = item["text"]

            rrf_raw = (1.0 / (self.RRF_K + bm25_pos[idx])) + (
                (1.0 / (self.RRF_K + sem_pos[idx])) if has_dense_signal else 0.0
            )
            rrf_norm = min(1.0, rrf_raw / max_rrf)

            if has_dense_signal:
                base_hybrid = (1.0 - semantic_weight) * entry["lexical_norm"] + semantic_weight * entry["semantic"]
            else:
                base_hybrid = entry["lexical_norm"]

            # Cross-signal reranking boosts: exact phrase match + title/section overlap + RRF consensus
            lower_text = raw_text.casefold()
            phrase_boost = 0.12 if (len(query_tokens) >= 2 and norm_query in lower_text) else 0.0
            meta_tokens = set(self._tokenize(f"{chunk.get('title') or ''} {chunk.get('section_label') or ''}"))
            meta_overlap = (len(query_terms & meta_tokens) / len(query_terms)) if (query_terms and meta_tokens) else 0.0
            rerank_score = min(1.0, base_hybrid * 0.85 + rrf_norm * 0.15 + phrase_boost + meta_overlap * 0.08)

            effective_min = min_relevance if has_dense_signal else min(min_relevance, 0.05)
            if rerank_score < effective_min:
                continue

            source_title = str(chunk.get("source") or chunk.get("title") or "unknown")
            doc_title = str(chunk.get("title") or source_title)
            page_num = chunk.get("page_number")
            section_label = chunk.get("section_label")

            scored_candidates.append({
                "id": chunk.get("id"),
                "source": source_title,
                "title": doc_title,
                "chunk_index": chunk.get("chunk_index", 0),
                "page_number": page_num,
                "section_label": section_label,
                "knowledge_base_id": chunk.get("knowledge_base_id"),
                "relevance_score": round(rerank_score, 4),
                "bm25_score": round(entry["bm25"], 4),
                "semantic_score": round(entry["semantic"], 4),
                "rrf_score": round(rrf_raw, 5),
                "retrieval_mode": retrieval_mode,
                "citation": {
                    "source": source_title,
                    "title": doc_title,
                    "chunk_index": chunk.get("chunk_index", 0),
                    "page_number": page_num,
                    "section_label": section_label,
                },
                "guarded_context": self._wrap_untrusted_chunk(
                    raw_text,
                    source_title,
                    page_number=page_num,
                    section_label=section_label,
                ),
                "prompt_injection_guarded": True,
            })

        scored_candidates.sort(key=lambda x: (x["relevance_score"], x["semantic_score"], x["bm25_score"]), reverse=True)
        return scored_candidates[:top_k]


retriever = HybridRetriever()
